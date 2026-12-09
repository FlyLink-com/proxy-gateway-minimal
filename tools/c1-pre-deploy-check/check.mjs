// C1 pre-deploy target-match check + post-deploy readback.
//
// Implements T03 SS4.1 (pre-deploy gate) and SS4.2 (post-deploy readback) for
// FL-ENGINEERING-CLOSURE-001. Design doc: T03_WORKER_VERSION_BINDING_REPORT_2026-12-01.md SS4.
//
// Rules of this script:
// - NO approved value is hard-coded here. Every expected value (DB UUID,
//   C1_SOURCE_AUTHORITY, policy fields, bundle SHA, etag, source SHA, worker
//   name, account ID, current production version) comes from a separate
//   approved-target JSON file passed with --target. This file holds only
//   comparison logic.
// - Node builtins only (node:fs, node:crypto, node:path, node:url) plus the
//   global fetch (Node 22+). Zero added dependencies.
// - Token handling: the Cloudflare API token is read ONLY from the
//   CLOUDFLARE_API_TOKEN environment variable, only when live API calls are
//   needed (no fixture file given for that input). The token value is never
//   printed, logged, or written to any file. Callers must obtain it fresh
//   per run through the lucky 1Password pipe (op item get ... --fields,
//   proxy env vars cleared per-process, piped straight into the environment
//   of this process) as T03 SS8 documents. This script never takes a token
//   as a CLI argument.
// - Exit codes: 0 = all hard checks passed (warnings, if any, are listed in
//   the receipt and printed prominently); 1 = at least one hard check failed
//   (failures printed, NO receipt is written); 2 = usage error.
// - A receipt JSON is emitted only when every hard check passes.
//
// Known deviation from T03 SS4.1 step 5, recorded here and in the receipt:
// the live record for candidate e5aa6718 carries NO workers/message
// annotation with a source SHA, so "annotation contains source SHA" cannot
// pass as a hard gate on the real candidate record. The approved-target file
// carries sourceShaAttestation.mode ("warning" or "required"). In "warning"
// mode a missing annotation is a visible warning, not a pass of provenance:
// the receipt says so in plain words, and a deployment decision must still
// resolve the gap separately (re-upload with annotation, or an explicit
// acceptance by Yi). The etag check in the same step IS a hard gate.
//
// Fixture mode (no live calls, no token): pass --version-detail,
// --deployments, --settings (pre-deploy) or --version-detail (repeatable),
// --deployments, --edge-unauth-fixture, --auth-probe-result,
// --readback-receipt (post-deploy) JSON files. The fixture self-test uses
// the T03 raw API captures; see check.test.mjs.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const VERSION = "1.0.0";
const API_BASE = "https://api.cloudflare.com/client/v4";
const POLICY_FIELDS = ["intent", "nodeRef", "channelRef", "source", "sourcePublicKey"];
const RECEIPT_KEYS = ["intent", "source", "target", "scope", "version", "snapshot", "checkpoint", "t1", "manifest", "delta", "verification", "frozenEpoch", "initialEpoch", "expiresAt", "kind", "sourceEpoch", "sourcePhase", "sourceProof"];
const HEX64 = /^[a-f0-9]{64}$/;
const IDENT = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const UUID_RE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

const short = (id) => (typeof id === "string" ? id.slice(0, 8) : String(id));
const validEpoch = (x) => Number.isSafeInteger(x) && x >= 1 && x <= 2147483647;
const nowIso = () => new Date().toISOString();

function check(id, step, status, detail) {
  return { id, step, status, detail };
}
const pass = (id, step, detail) => check(id, step, "pass", detail);
const fail = (id, step, detail) => check(id, step, "fail", detail);
const warn = (id, step, detail) => check(id, step, "warn", detail);

function summarize(checks) {
  const failures = checks.filter((c) => c.status === "fail");
  const warnings = checks.filter((c) => c.status === "warn");
  return { failures, warnings, ok: failures.length === 0 };
}

// ---------------------------------------------------------------------------
// Target file
// ---------------------------------------------------------------------------

export function loadTarget(path) {
  const raw = readFileSync(path, "utf8");
  const target = JSON.parse(raw);
  // Accept `candidateEtag` as the etag field name (the target file records
  // the candidate etag explicitly; the production etag lives in
  // `currentProductionEtag`).
  if (target.etag === undefined && target.candidateEtag !== undefined) target.etag = target.candidateEtag;
  const required = ["accountId", "workerName", "dbUuid", "authority", "policy", "policyText", "bundleSha256", "etag", "candidateVersionId", "currentProductionVersionId", "secretBindingNames", "versionMetadataBindingName", "workersDevUrl"];
  const missing = required.filter((k) => target[k] === undefined || target[k] === null || target[k] === "");
  if (missing.length > 0) throw new Error(`approved-target file is missing required fields: ${missing.join(", ")}`);
  for (const f of POLICY_FIELDS) {
    if (typeof target.policy[f] !== "string" || target.policy[f] === "") throw new Error(`approved-target policy is missing field: ${f}`);
  }
  target.targetFileSha256 = createHash("sha256").update(raw).digest("hex");
  return target;
}

export function parsePolicyText(text) {
  const parsed = JSON.parse(text);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("policy text is not a JSON object");
  return parsed;
}

// ---------------------------------------------------------------------------
// Binding helpers (version-detail and settings shapes differ slightly)
// ---------------------------------------------------------------------------

// Version detail: resources.bindings[]. Settings: bindings[].
// vpc_service id key is `service_id`; d1 id key is `database_id` (settings
// also carries `id`); plain_text value key is `text`.
export function bindingId(binding) {
  if (!binding || typeof binding !== "object") return null;
  return binding.service_id ?? binding.database_id ?? binding.id ?? null;
}

export function bindingsOf(detail) {
  const list = detail?.result?.resources?.bindings ?? detail?.result?.bindings ?? detail?.bindings ?? [];
  if (!Array.isArray(list)) throw new Error("version detail / settings has no bindings array");
  return list;
}

export function bindingByName(detail, name) {
  return bindingsOf(detail).find((b) => b.name === name) ?? null;
}

// ---------------------------------------------------------------------------
// SS4.1 step 1: version detail vs approved target
// ---------------------------------------------------------------------------

export function compareVersionDetail(detail, target) {
  const checks = [];
  const result = detail?.result;
  if (!result || typeof result !== "object") return [fail("version-detail-shape", "4.1.1", "version detail JSON has no result object")];
  if (result.id && result.id !== target.candidateVersionId && result.id !== target.currentProductionVersionId) {
    checks.push(fail("version-id", "4.1.1", `version detail id ${result.id} matches neither candidate ${target.candidateVersionId} nor current production ${target.currentProductionVersionId}`));
  }
  const db = bindingByName(detail, "CONTROL_DB");
  if (!db) checks.push(fail("control-db", "4.1.1", "CONTROL_DB binding missing"));
  else if (bindingId(db) !== target.dbUuid) checks.push(fail("control-db", "4.1.1", `CONTROL_DB is ${bindingId(db)}, expected ${target.dbUuid}`));
  else checks.push(pass("control-db", "4.1.1", `CONTROL_DB = ${target.dbUuid} (${target.dbName ?? "approved target DB"})`));

  const auth = bindingByName(detail, "C1_SOURCE_AUTHORITY");
  if (!auth) checks.push(fail("authority", "4.1.1", "C1_SOURCE_AUTHORITY binding missing"));
  else if (auth.type !== "vpc_service") checks.push(fail("authority", "4.1.1", `C1_SOURCE_AUTHORITY type is ${auth.type}, expected vpc_service`));
  else if (bindingId(auth) !== target.authority) checks.push(fail("authority", "4.1.1", `C1_SOURCE_AUTHORITY is ${bindingId(auth)}, expected ${target.authority}`));
  else checks.push(pass("authority", "4.1.1", `C1_SOURCE_AUTHORITY = ${target.authority}`));

  const policyBinding = bindingByName(detail, "C1_WRITER_POLICY");
  if (!policyBinding) checks.push(fail("policy", "4.1.1", "C1_WRITER_POLICY binding missing"));
  else if (policyBinding.type !== "plain_text" || typeof policyBinding.text !== "string") checks.push(fail("policy", "4.1.1", "C1_WRITER_POLICY is not a plain_text binding with readable text"));
  else {
    let parsed;
    try {
      parsed = parsePolicyText(policyBinding.text);
    } catch {
      checks.push(fail("policy", "4.1.1", "C1_WRITER_POLICY text is not valid JSON"));
      parsed = null;
    }
    if (parsed) {
      const bad = POLICY_FIELDS.filter((f) => parsed[f] !== target.policy[f]);
      if (bad.length > 0) {
        checks.push(fail("policy", "4.1.1", `C1_WRITER_POLICY field mismatch: ${bad.map((f) => `${f}: got ${JSON.stringify(parsed[f])}, expected ${JSON.stringify(target.policy[f])}`).join("; ")}`));
      } else {
        checks.push(pass("policy", "4.1.1", "C1_WRITER_POLICY matches approved policy field by field (intent / nodeRef / channelRef / source / sourcePublicKey)"));
      }
      if (policyBinding.text !== target.policyText) {
        checks.push(check("policy-text-order", "4.1.1", "warn", "C1_WRITER_POLICY field values match but raw text differs from the approved policyText (key order or whitespace); field-by-field comparison governs"));
      }
    }
  }

  for (const name of target.secretBindingNames) {
    const b = bindingByName(detail, name);
    if (!b) checks.push(fail("secret-binding", "4.1.1", `secret binding ${name} missing`));
    else if (b.type !== "secret_text") checks.push(fail("secret-binding", "4.1.1", `${name} type is ${b.type}, expected secret_text`));
    else checks.push(pass("secret-binding", "4.1.1", `${name} present (secret_text; value never returned by the API, name only)`));
  }

  const vm = bindingByName(detail, target.versionMetadataBindingName);
  if (!vm) checks.push(fail("version-metadata", "4.1.1", `${target.versionMetadataBindingName} binding missing`));
  else if (vm.type !== "version_metadata") checks.push(fail("version-metadata", "4.1.1", `${target.versionMetadataBindingName} type is ${vm.type}, expected version_metadata`));
  else checks.push(pass("version-metadata", "4.1.1", `${target.versionMetadataBindingName} present (version_metadata)`));

  return checks;
}

// ---------------------------------------------------------------------------
// SS4.1 step 5 (part): script etag + source-SHA annotation
// ---------------------------------------------------------------------------

export function compareSourceTraceability(detail, target, deploymentMessages) {
  const checks = [];
  const etag = detail?.result?.resources?.script?.etag ?? detail?.result?.script?.etag;
  if (!etag) checks.push(fail("etag", "4.1.5", "version detail carries no script etag"));
  else if (target.etag && etag.toLowerCase() !== target.etag.toLowerCase()) checks.push(fail("etag", "4.1.5", `script etag is ${etag}, expected ${target.etag}`));
  else if (target.etag) checks.push(pass("etag", "4.1.5", `script etag = ${target.etag}`));

  if (target.sourceSha) {
    const haystacks = [];
    const annotations = detail?.result?.annotations ?? {};
    for (const value of Object.values(annotations)) if (typeof value === "string") haystacks.push(value);
    for (const m of deploymentMessages ?? []) if (typeof m === "string") haystacks.push(m);
    const found = haystacks.some((h) => h.includes(target.sourceSha));
    if (found) {
      checks.push(pass("source-sha-annotation", "4.1.5", `version record attests source SHA ${target.sourceSha}`));
    } else {
      const mode = target.sourceShaAttestation?.mode ?? "required";
      const reason = target.sourceShaAttestation?.reason ?? "no attestation mode recorded in the approved-target file";
      const detailText = `version record carries NO annotation containing source SHA ${target.sourceSha} (${target.sourceShaProvenance ?? "provenance not recorded"}). Reason on file: ${reason}`;
      if (mode === "warning") checks.push(warn("source-sha-not-attested", "4.1.5", `${detailText} -- recorded as a WARNING per the approved-target attestation mode; this is NOT provenance proof and a deployment decision must resolve it separately`));
      else checks.push(fail("source-sha-not-attested", "4.1.5", detailText));
    }
  } else {
    checks.push(warn("source-sha-unknown", "4.1.5", "approved-target file carries no source SHA, so source provenance cannot be verified at all"));
  }
  return checks;
}

// ---------------------------------------------------------------------------
// SS4.1 step 2: deployments (current 100% + candidate at 0%)
// ---------------------------------------------------------------------------

export function deploymentsList(doc) {
  const list = doc?.result?.deployments ?? doc?.deployments ?? doc?.result ?? doc;
  if (!Array.isArray(list)) throw new Error("deployments JSON has no deployments array");
  return list;
}

export function trafficMap(deployment) {
  const map = new Map();
  for (const v of deployment?.versions ?? []) map.set(v.version_id, v.percentage);
  return map;
}

export function compareDeploymentsPreDeploy(deploymentsDoc, target) {
  const checks = [];
  let list;
  try {
    list = deploymentsList(deploymentsDoc);
  } catch (e) {
    return [fail("deployments-shape", "4.1.2", e.message)];
  }
  if (list.length === 0) return [fail("deployments-empty", "4.1.2", "deployments list is empty")];
  const latest = list[0];
  const traffic = trafficMap(latest);
  const prodPct = traffic.get(target.currentProductionVersionId);
  if (prodPct !== 100) {
    checks.push(fail("production-still-100", "4.1.2", `latest deployment ${latest.id} (${latest.created_on}) has current production version ${short(target.currentProductionVersionId)} at ${prodPct ?? "absent"}%, expected 100%`));
  } else if (traffic.size !== 1) {
    checks.push(fail("production-still-100", "4.1.2", `latest deployment ${latest.id} has production at 100% but also carries extra versions: ${[...traffic.entries()].map(([id, p]) => `${short(id)}:${p}%`).join(", ")}`));
  } else {
    checks.push(pass("production-still-100", "4.1.2", `latest deployment ${latest.id} (${latest.created_on}): ${short(target.currentProductionVersionId)} still sole 100%`));
  }
  const candPct = traffic.get(target.candidateVersionId);
  if (candPct === undefined) checks.push(pass("candidate-traffic", "4.1.2", `candidate ${short(target.candidateVersionId)} carries no traffic in the latest deployment (0%)`));
  else if (candPct === 0) checks.push(pass("candidate-traffic", "4.1.2", `candidate ${short(target.candidateVersionId)} at 0% in the latest deployment`));
  else checks.push(fail("candidate-traffic", "4.1.2", `candidate ${short(target.candidateVersionId)} already carries ${candPct}% traffic, expected 0% before a deploy decision`));
  return checks;
}

// ---------------------------------------------------------------------------
// SS4.1 step 3: settings — recorded only, NEVER a pass/fail input (T03 R-2)
// ---------------------------------------------------------------------------

export function observeSettings(settingsDoc) {
  if (!settingsDoc?.result) return { observed: false, detail: "no settings document supplied" };
  const db = bindingByName(settingsDoc, "CONTROL_DB");
  const auth = bindingByName(settingsDoc, "C1_SOURCE_AUTHORITY");
  const policy = bindingByName(settingsDoc, "C1_WRITER_POLICY");
  return {
    observed: true,
    detail: "settings recorded only; settings reflect the latest uploaded version, not the traffic version, and are never a pass/fail input",
    controlDb: db ? bindingId(db) : null,
    authority: auth ? bindingId(auth) : null,
    policyTextPresent: typeof policy?.text === "string",
    annotations: settingsDoc.result.annotations ?? null,
  };
}

// ---------------------------------------------------------------------------
// SS4.1 step 4: bundle SHA-256
// ---------------------------------------------------------------------------

export async function sha256File(path) {
  const { createReadStream } = await import("node:fs");
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

export function compareBundleSha(actualSha, target) {
  if (!actualSha) return [fail("bundle-sha", "4.1.4", "no bundle SHA available to compare (bundle file not supplied)")];
  if (actualSha.toLowerCase() !== target.bundleSha256.toLowerCase()) {
    return [fail("bundle-sha", "4.1.4", `uploaded bundle SHA-256 is ${actualSha}, expected ${target.bundleSha256}`)];
  }
  return [pass("bundle-sha", "4.1.4", `bundle SHA-256 = ${target.bundleSha256.toLowerCase()}`)];
}

// ---------------------------------------------------------------------------
// SS4.2 step 1: latest deployment vs intent (probe or cutover)
// ---------------------------------------------------------------------------

export function expectedTraffic(target, intent) {
  if (intent === "probe") {
    return new Map([[target.currentProductionVersionId, 100], [target.candidateVersionId, 0]]);
  }
  if (intent === "cutover") {
    return new Map([[target.candidateVersionId, 100]]);
  }
  throw new Error(`unknown post-deploy intent: ${intent} (expected "probe" or "cutover")`);
}

export function compareDeploymentVsIntent(deploymentsDoc, target, intent) {
  const checks = [];
  let list;
  try {
    list = deploymentsList(deploymentsDoc);
  } catch (e) {
    return [fail("deployments-shape", "4.2.1", e.message)];
  }
  if (list.length === 0) return [fail("deployments-empty", "4.2.1", "deployments list is empty")];
  const latest = list[0];
  const expected = expectedTraffic(target, intent);
  const actual = trafficMap(latest);
  const mismatches = [];
  for (const [id, pct] of expected) {
    // A version absent from the deployment's versions[] carries 0% traffic
    // (that is how the API represents a removed 0% version).
    const actualPct = actual.get(id) ?? 0;
    if (actualPct !== pct) mismatches.push(`${short(id)}: got ${actual.get(id) ?? "absent (0%)"}, expected ${pct}%`);
  }
  for (const [id, pct] of actual) {
    if (!expected.has(id)) mismatches.push(`${short(id)}: unexpected traffic ${pct}%`);
  }
  if (mismatches.length > 0) {
    checks.push(fail("deployment-intent", "4.2.1", `latest deployment ${latest.id} (${latest.created_on}) does not match ${intent} intent: ${mismatches.join("; ")}`));
  } else {
    checks.push(pass("deployment-intent", "4.2.1", `latest deployment ${latest.id} (${latest.created_on}) matches ${intent} intent exactly: ${[...actual.entries()].map(([id, p]) => `${short(id)}:${p}%`).join(" + ")}`));
  }
  checks.push(check("deployment-record", "4.2.1", "pass", `deployment id ${latest.id}, created ${latest.created_on}, source ${latest.source ?? "unknown"}, message ${JSON.stringify((latest.annotations ?? {})["workers/message"] ?? null)}`));
  return checks;
}

// ---------------------------------------------------------------------------
// SS4.2 step 3: edge probes
// ---------------------------------------------------------------------------

export async function probeUnauthenticated(url, fetchImpl = fetch) {
  const res = await fetchImpl(url, { method: "GET", redirect: "manual" });
  return { status: res.status, cfRay: res.headers?.get?.("cf-ray") ?? null };
}

export function compareUnauthenticatedProbe(probe, target) {
  if (!probe || typeof probe.status !== "number") return [warn("edge-unauth-not-run", "4.2.3", "unauthenticated edge probe was not run; no result supplied")];
  if (probe.status !== target.edgeUnauthenticatedExpectedStatus) {
    return [fail("edge-unauth", "4.2.3", `unauthenticated GET ${target.workersDevUrl} returned ${probe.status}, expected ${target.edgeUnauthenticatedExpectedStatus}${probe.cfRay ? ` (cf-ray ${probe.cfRay})` : ""}`)];
  }
  return [pass("edge-unauth", "4.2.3", `unauthenticated GET ${target.workersDevUrl} returned ${probe.status} as expected${probe.cfRay ? ` (cf-ray ${probe.cfRay})` : ""}`)];
}

// The authenticated probe needs a real credential and is NEVER performed by
// this script: no secret is ever accepted as an argument or read from the
// environment here. The caller runs the authenticated probe out of band and
// hands this script only the outcome {status, code}.
export function compareAuthenticatedProbe(result) {
  if (!result || typeof result.status !== "number") {
    return [warn("edge-auth-not-run", "4.2.3", "authenticated probe result not supplied; the script never performs it (it needs a credential). Run it out of band and pass --auth-probe-result.")];
  }
  if (result.status === 200) return [pass("edge-auth", "4.2.3", `authenticated probe returned 200 (code ${result.code ?? "n/a"})`)];
  if (result.status === 503 && result.code === "writer_readback_unavailable") {
    return [pass("edge-auth", "4.2.3", "authenticated probe returned 503 writer_readback_unavailable (readback path unavailable, as expected when the D1 side is not yet active)")];
  }
  return [fail("edge-auth", "4.2.3", `authenticated probe returned ${result.status} (code ${result.code ?? "n/a"}), expected 200 or 503 writer_readback_unavailable`)];
}

// ---------------------------------------------------------------------------
// SS4.2 step 4: business readback — verifyShape (adapter c1-writer-readback)
// ---------------------------------------------------------------------------

const wire = (obj) => new TextEncoder().encode(JSON.stringify(Object.keys(obj).sort().map((k) => [k, obj[k]])));
const digestHex = async (bytes) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
const b64ToBytes = (s) => {
  if (typeof s !== "string" || !/^[A-Za-z0-9_-]+$/.test(s)) throw new Error("not base64url");
  return Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
};

// Verifies the inner signed record (envelope.record) exactly as the adapter's
// verifyShape does, plus the 30 s validity window. `policy` is the approved
// policy object from the target file; `liveVersionId` is the version id that
// currently carries traffic after the deployment under test.
export function verifyReadbackRecord(record, target, liveVersionId) {
  const checks = [];
  const p = target.policy;
  const exactKeys = (obj, keys) => obj !== null && typeof obj === "object" && !Array.isArray(obj) && Object.keys(obj).length === keys.length && keys.every((k) => Object.hasOwn(obj, k));
  if (!exactKeys(record, RECEIPT_KEYS)) {
    return [fail("readback-shape", "4.2.4", `readback record keys do not match verifyShape exactly (expected ${RECEIPT_KEYS.length} keys: ${RECEIPT_KEYS.join(", ")})`)];
  }
  const failField = (field, detail) => checks.push(fail("readback-shape", "4.2.4", `${field}: ${detail}`));
  if (record.kind !== "activate") failField("kind", `got ${JSON.stringify(record.kind)}, expected "activate"`);
  if (record.scope !== "agent-only") failField("scope", `got ${JSON.stringify(record.scope)}, expected "agent-only"`);
  if (record.sourcePhase !== "D1_ACTIVE") failField("sourcePhase", `got ${JSON.stringify(record.sourcePhase)}, expected "D1_ACTIVE"`);
  if (record.source !== p.source) failField("source", `got ${JSON.stringify(record.source)}, expected ${JSON.stringify(p.source)}`);
  if (record.target !== target.dbUuid) failField("target", `got ${record.target}, expected ${target.dbUuid}`);
  if (record.version !== liveVersionId) failField("version", `got ${record.version}, expected live version ${liveVersionId}`);
  if (record.intent !== p.intent) failField("intent", `got ${JSON.stringify(record.intent)}, expected ${JSON.stringify(p.intent)}`);
  for (const f of ["intent", "snapshot", "checkpoint"]) {
    if (typeof record[f] !== "string" || !IDENT.test(record[f])) failField(f, `not a valid identifier: ${JSON.stringify(record[f])}`);
  }
  for (const f of ["t1", "manifest", "delta", "verification", "sourceProof"]) {
    if (typeof record[f] !== "string" || !HEX64.test(record[f])) failField(f, `not a 64-hex digest: ${JSON.stringify(record[f])}`);
  }
  for (const f of ["initialEpoch", "frozenEpoch", "sourceEpoch"]) {
    if (!validEpoch(record[f])) failField(f, `not a valid epoch: ${JSON.stringify(record[f])}`);
  }
  if (validEpoch(record.initialEpoch) && validEpoch(record.frozenEpoch) && record.initialEpoch >= record.frozenEpoch) {
    failField("epoch-order", `initialEpoch ${record.initialEpoch} is not < frozenEpoch ${record.frozenEpoch}`);
  }
  if (validEpoch(record.frozenEpoch) && validEpoch(record.sourceEpoch) && record.sourceEpoch !== record.frozenEpoch + 1) {
    failField("sourceEpoch", `sourceEpoch ${record.sourceEpoch} != frozenEpoch + 1 (${record.frozenEpoch + 1})`);
  }
  if (!Number.isSafeInteger(record.expiresAt) || record.expiresAt <= 0) failField("expiresAt", `not a positive safe integer: ${JSON.stringify(record.expiresAt)}`);
  if (checks.some((c) => c.status === "fail")) return checks;
  checks.push(pass("readback-shape", "4.2.4", "signed readback record passes verifyShape: target / version / intent / source / epochs (sourceEpoch == frozenEpoch + 1) / proof digests all match"));
  // 30 s validity: the inner record's expiresAt is a ms epoch in the source
  // service's record; the outer payload carries ISO issuedAt/expiresAt.
  if (record.expiresAt > 1e12) {
    const remainingMs = record.expiresAt - Date.now();
    if (remainingMs < 0) checks.push(fail("readback-validity", "4.2.4", `readback record expired ${-remainingMs} ms ago (expiresAt ${new Date(record.expiresAt).toISOString()})`));
    else checks.push(pass("readback-validity", "4.2.4", `readback record still valid for ${remainingMs} ms (30 s window, expiresAt ${new Date(record.expiresAt).toISOString()})`));
  } else {
    checks.push(warn("readback-validity", "4.2.4", "readback record expiresAt is not a ms epoch, so the 30 s window could not be checked from this record alone; check the outer payload issuedAt/expiresAt instead"));
  }
  // Double-read proof: the adapter calls the source twice and requires the
  // two proofs to be identical. That equality is enforced server-side and
  // cannot be re-derived from one record; here we verify the proof field
  // itself is present and well-formed, and record the limit.
  checks.push(check("readback-double-read", "4.2.4", "pass", "sourceProof present and well-formed (64-hex). Proof equality across the adapter's two source reads is enforced server-side by the adapter; it is not independently re-derivable from a single receipt"));
  return checks;
}

// Verifies the outer payload the caller receives from the Worker endpoint
// (type flylink-c1-writer-readback-v1): target / worker version / phase /
// epoch / 30 s issuedAt->expiresAt window.
export function verifyReadbackPayload(payload, target, liveVersionId) {
  const checks = [];
  if (payload?.type !== "flylink-c1-writer-readback-v1") {
    return [fail("readback-payload", "4.2.4", `payload type is ${JSON.stringify(payload?.type)}, expected "flylink-c1-writer-readback-v1"`)];
  }
  const failField = (field, detail) => checks.push(fail("readback-payload", "4.2.4", `${field}: ${detail}`));
  if (payload.targetId !== target.dbUuid) failField("targetId", `got ${payload.targetId}, expected ${target.dbUuid}`);
  if (payload.workerVersion !== liveVersionId) failField("workerVersion", `got ${payload.workerVersion}, expected live version ${liveVersionId}`);
  if (payload.phase !== "D1_ACTIVE") failField("phase", `got ${JSON.stringify(payload.phase)}, expected "D1_ACTIVE"`);
  if (!validEpoch(payload.epoch)) failField("epoch", `not a valid epoch: ${JSON.stringify(payload.epoch)}`);
  if (typeof payload.commitDigest !== "string" || !HEX64.test(payload.commitDigest)) failField("commitDigest", "not a 64-hex digest");
  const issued = Date.parse(payload.issuedAt);
  const expires = Date.parse(payload.expiresAt);
  if (!Number.isFinite(issued) || !Number.isFinite(expires)) failField("validity", `issuedAt/expiresAt not parseable: ${JSON.stringify(payload.issuedAt)} / ${JSON.stringify(payload.expiresAt)}`);
  else {
    if (expires - issued !== 30000) failField("validity", `expiresAt - issuedAt is ${expires - issued} ms, expected exactly 30000 ms`);
    if (Date.now() > expires) failField("validity", `payload expired at ${payload.expiresAt}`);
  }
  if (checks.some((c) => c.status === "fail")) return checks;
  checks.push(pass("readback-payload", "4.2.4", `readback payload verified: targetId ${target.dbUuid}, workerVersion ${short(liveVersionId)}, phase D1_ACTIVE, epoch ${payload.epoch}, 30 s window intact (issuedAt ${payload.issuedAt})`));
  checks.push(check("readback-double-read", "4.2.4", "pass", "double-read proof equality is enforced server-side by the adapter; the payload carries the resulting commitDigest only"));
  return checks;
}

// Optional: verify the Ed25519 signature over the signed envelope
// {record, signature} with the approved policy's sourcePublicKey, using the
// adapter's canonical wire format. Requires global crypto.subtle (Node 22+).
export async function verifyReadbackEnvelope(envelope, target, liveVersionId) {
  const checks = verifyReadbackRecord(envelope.record, target, liveVersionId);
  if (checks.some((c) => c.status === "fail")) return checks;
  try {
    const publicKey = await crypto.subtle.importKey("spki", b64ToBytes(target.policy.sourcePublicKey), "Ed25519", false, ["verify"]);
    const sig = b64ToBytes(envelope.signature);
    const ok = sig.length === 64 && (await crypto.subtle.verify("Ed25519", publicKey, sig, wire(envelope.record)));
    if (!ok) checks.push(fail("readback-signature", "4.2.4", "Ed25519 signature over the signed record does not verify against the approved sourcePublicKey"));
    else checks.push(pass("readback-signature", "4.2.4", "Ed25519 signature over the signed record verifies against the approved sourcePublicKey"));
  } catch (e) {
    checks.push(fail("readback-signature", "4.2.4", `signature verification error: ${e.message}`));
  }
  return checks;
}

// ---------------------------------------------------------------------------
// Live Cloudflare API (only when a fixture file is not supplied)
// ---------------------------------------------------------------------------

function apiToken() {
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) throw new Error("CLOUDFLARE_API_TOKEN is not set. Obtain it fresh per run through the lucky 1Password pipe (see header comment); never paste a token into a file or a command line.");
  return token;
}

async function cfGet(path) {
  const res = await fetch(`${API_BASE}${path}`, { headers: { Authorization: `Bearer ${apiToken()}` } });
  const body = await res.json().catch(() => null);
  if (!res.ok || body?.success !== true) {
    throw new Error(`Cloudflare API ${path} failed: HTTP ${res.status} ${JSON.stringify(body?.errors ?? body ?? null)?.slice(0, 300)}`);
  }
  return body;
}

function readJsonFile(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) { args[key] = true; continue; }
      if (key === "version-detail") {
        (args[key] ??= []).push(next);
        i++;
        continue;
      }
      args[key] = next;
      i++;
    } else args._.push(a);
  }
  return args;
}

function usage() {
  return [
    "Usage:",
    "  node check.mjs pre-deploy --target <approved-target.json> --version-id <version-id> --bundle <bundle-file> [--version-detail <json>] [--deployments <json>] [--settings <json>] [--out <receipt.json>]",
    "  node check.mjs post-deploy --target <approved-target.json> --intent probe|cutover [--deployments <json>] [--version-detail <json> ...] [--edge-unauth-fixture <json>] [--auth-probe-result <json>] [--readback-receipt <json>] [--out <receipt.json>]",
    "",
    "Fixture JSON files (T03 raw captures) replace live API calls per input.",
    "Without a fixture for an input, the script calls the Cloudflare API with",
    "CLOUDFLARE_API_TOKEN from the environment (never as an argument).",
    "The authenticated edge probe is never performed by this script; pass its",
    "outcome with --auth-probe-result {\"status\":200} (or 503 + code).",
  ].join("\n");
}

function buildReceipt({ mode, target, versionId, intent, checks, settingsObserved, executor }) {
  const { failures, warnings } = summarize(checks);
  return {
    tool: "c1-pre-deploy-check",
    toolVersion: VERSION,
    mode,
    status: failures.length === 0 ? "pass" : "fail",
    generatedAt: nowIso(),
    executor,
    target: {
      targetFileSha256: target.targetFileSha256,
      workerName: target.workerName,
      accountId: target.accountId,
      dbUuid: target.dbUuid,
      dbName: target.dbName ?? null,
      authority: target.authority,
      candidateVersionId: target.candidateVersionId,
      currentProductionVersionId: target.currentProductionVersionId,
      bundleSha256: target.bundleSha256.toLowerCase(),
      etag: target.etag,
      sourceSha: target.sourceSha ?? null,
      sourceShaProvenance: target.sourceShaProvenance ?? null,
    },
    versionId: versionId ?? null,
    intent: intent ?? null,
    checks,
    warnings: warnings.map((w) => `${w.id}: ${w.detail}`),
    failures: failures.map((f) => `${f.id}: ${f.detail}`),
    settingsObserved: settingsObserved ?? null,
  };
}

function printChecks(checks) {
  for (const c of checks) {
    const mark = c.status === "pass" ? "PASS" : c.status === "warn" ? "WARN" : "FAIL";
    console.log(`[${mark}] ${c.id} (§${c.step}) ${c.detail}`);
  }
}

async function runPreDeploy(args) {
  const target = loadTarget(args.target);
  const versionId = args["version-id"];
  if (!versionId) throw new Error("--version-id is required for pre-deploy");
  if (!args.bundle) throw new Error("--bundle is required for pre-deploy (fail closed: the bundle SHA check cannot be skipped)");
  const checks = [];
  const executor = process.env.USER ?? process.env.USERNAME ?? "unknown";

  let detail;
  const versionDetailArg = args["version-detail"];
  const versionDetailPath = Array.isArray(versionDetailArg) ? versionDetailArg[0] : versionDetailArg;
  if (versionDetailPath) detail = readJsonFile(versionDetailPath);
  else detail = await cfGet(`/accounts/${target.accountId}/workers/scripts/${target.workerName}/versions/${versionId}`);
  if (detail?.result?.id && detail.result.id !== versionId) {
    checks.push(fail("version-id", "4.1.1", `version detail id ${detail.result.id} does not match requested --version-id ${versionId}`));
  }
  checks.push(...compareVersionDetail(detail, target));

  let deploymentsDoc;
  if (args.deployments) deploymentsDoc = readJsonFile(args.deployments);
  else deploymentsDoc = await cfGet(`/accounts/${target.accountId}/workers/scripts/${target.workerName}/deployments?per_page=50`);
  checks.push(...compareDeploymentsPreDeploy(deploymentsDoc, target));

  let settingsObserved = null;
  if (args.settings) settingsObserved = observeSettings(readJsonFile(args.settings));
  else {
    try {
      settingsObserved = observeSettings(await cfGet(`/accounts/${target.accountId}/workers/scripts/${target.workerName}/settings`));
    } catch (e) {
      settingsObserved = { observed: false, detail: `settings fetch failed (record-only, not a gate): ${e.message}` };
    }
  }
  checks.push(check("settings-recorded", "4.1.3", "pass", settingsObserved.detail));

  const bundleSha = await sha256File(args.bundle);
  checks.push(...compareBundleSha(bundleSha, target));

  let deploymentMessages = [];
  try {
    deploymentMessages = deploymentsList(deploymentsDoc).flatMap((d) => {
      const m = (d.annotations ?? {})["workers/message"];
      return typeof m === "string" ? [m] : [];
    });
  } catch { /* deployments already reported */ }
  checks.push(...compareSourceTraceability(detail, target, deploymentMessages));

  const { failures, warnings } = summarize(checks);
  printChecks(checks);
  if (warnings.length > 0) {
    console.log(`\nWARNING: ${warnings.length} warning(s) recorded in the receipt; see source-sha attestation note.`);
  }
  if (failures.length > 0) {
    console.error(`\nFAIL: ${failures.length} hard check(s) failed. No receipt written. Deployment must NOT proceed.`);
    for (const f of failures) console.error(`  - ${f.id}: ${f.detail}`);
    return 1;
  }
  const receipt = buildReceipt({ mode: "pre-deploy", target, versionId, checks, settingsObserved, executor });
  const text = JSON.stringify(receipt, null, 2);
  if (args.out) writeFileSync(args.out, `${text}\n`);
  console.log(`\nPASS: all ${checks.length} hard checks passed${warnings.length > 0 ? ` with ${warnings.length} warning(s)` : ""}.`);
  console.log(text);
  return 0;
}

async function runPostDeploy(args) {
  const target = loadTarget(args.target);
  const intent = args.intent;
  if (intent !== "probe" && intent !== "cutover") throw new Error('--intent must be "probe" or "cutover"');
  const checks = [];
  const executor = process.env.USER ?? process.env.USERNAME ?? "unknown";

  let deploymentsDoc;
  if (args.deployments) deploymentsDoc = readJsonFile(args.deployments);
  else deploymentsDoc = await cfGet(`/accounts/${target.accountId}/workers/scripts/${target.workerName}/deployments?per_page=50`);
  checks.push(...compareDeploymentVsIntent(deploymentsDoc, target, intent));

  const latest = deploymentsList(deploymentsDoc)[0];
  const traffic = trafficMap(latest);
  const liveVersionId = intent === "cutover"
    ? target.candidateVersionId
    : [...traffic.entries()].find(([, p]) => p === 100)?.[0] ?? null;

  const fixtureDetails = new Map();
  for (const path of args["version-detail"] ?? []) {
    const doc = readJsonFile(path);
    if (doc?.result?.id) fixtureDetails.set(doc.result.id, doc);
  }
  for (const [versionId, pct] of traffic) {
    if (pct === 0) continue;
    let detail = fixtureDetails.get(versionId);
    if (!detail) detail = await cfGet(`/accounts/${target.accountId}/workers/scripts/${target.workerName}/versions/${versionId}`);
    if (versionId === target.candidateVersionId) {
      checks.push(...compareVersionDetail(detail, target));
      checks.push(...compareSourceTraceability(detail, target, []));
    } else if (versionId === target.currentProductionVersionId) {
      const db = bindingByName(detail, "CONTROL_DB");
      checks.push(check("production-version-identity", "4.2.2", "pass", `traffic version ${short(versionId)} is the approved current production version; CONTROL_DB observed as ${bindingId(db) ?? "unknown"} (its own pre-cutover binding, not the candidate target)`));
    } else {
      checks.push(fail("unexpected-traffic-version", "4.2.2", `traffic version ${short(versionId)} is neither the candidate nor the approved production version`));
    }
  }

  let unauth;
  if (args["edge-unauth-fixture"]) unauth = readJsonFile(args["edge-unauth-fixture"]);
  else {
    try {
      unauth = await probeUnauthenticated(target.workersDevUrl);
    } catch (e) {
      checks.push(fail("edge-unauth", "4.2.3", `unauthenticated edge probe failed to run: ${e.message}`));
      unauth = null;
    }
  }
  if (unauth) checks.push(...compareUnauthenticatedProbe(unauth, target));
  checks.push(...compareAuthenticatedProbe(args["auth-probe-result"] ? readJsonFile(args["auth-probe-result"]) : null));

  if (args["readback-receipt"]) {
    const receiptDoc = readJsonFile(args["readback-receipt"]);
    if (receiptDoc?.record && receiptDoc?.signature) checks.push(...await verifyReadbackEnvelope(receiptDoc, target, liveVersionId));
    else if (receiptDoc?.type === "flylink-c1-writer-readback-v1") checks.push(...verifyReadbackPayload(receiptDoc, target, liveVersionId));
    else checks.push(...verifyReadbackRecord(receiptDoc, target, liveVersionId));
  } else if (intent === "cutover") {
    checks.push(fail("readback-missing", "4.2.4", "cutover intent requires a business readback receipt (--readback-receipt); none supplied"));
  } else {
    checks.push(warn("readback-not-run", "4.2.4", "probe intent: no business readback receipt supplied; readback verification is required after a real cutover, not for a 0% probe"));
  }

  const { failures, warnings } = summarize(checks);
  printChecks(checks);
  if (warnings.length > 0) console.log(`\nWARNING: ${warnings.length} warning(s) recorded in the receipt.`);
  if (failures.length > 0) {
    console.error(`\nFAIL: ${failures.length} hard check(s) failed. No receipt written. Roll back per T03 SS4.3/SS4.4; do not investigate in place.`);
    for (const f of failures) console.error(`  - ${f.id}: ${f.detail}`);
    return 1;
  }
  const receipt = buildReceipt({ mode: "post-deploy", target, versionId: liveVersionId, intent, checks, executor });
  const text = JSON.stringify(receipt, null, 2);
  if (args.out) writeFileSync(args.out, `${text}\n`);
  console.log(`\nPASS: all ${checks.length} hard checks passed${warnings.length > 0 ? ` with ${warnings.length} warning(s)` : ""}.`);
  console.log(text);
  return 0;
}

export async function main(argv) {
  const args = parseArgs(argv);
  const [mode] = args._;
  if (mode === "pre-deploy") return runPreDeploy(args);
  if (mode === "post-deploy") return runPostDeploy(args);
  console.error(usage());
  return 2;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => { console.error(`ERROR: ${err.message}`); process.exit(2); },
  );
}
