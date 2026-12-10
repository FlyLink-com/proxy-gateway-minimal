// G4 Agent desired-state publish chain (operator CLI).
//
// Publishes one desired state (node + channels + materials refs/digests,
// optionally one Agent API credential digest) into the control-plane D1
// through the Cloudflare D1 REST API. This is the candidate -> D1 leg
// that isolation seeds previously did with direct INSERTs.
//
// Safety properties:
// - The Cloudflare API token is read from stdin only; it is never taken
//   from argv/env and never printed or written to disk.
// - Only SHA-256 digests enter D1: the Agent bearer token itself and
//   material bytes never pass through this tool. The input JSON carries
//   `credential.tokenSha256` (digest) and material digests only.
// - The live writer authority row is read first and publishing refuses
//   unless authority=D1 / phase=D1_ACTIVE; the epoch is reported from
//   that live read, never hardcoded. P0-2: all writes then land as ONE
//   multi-statement D1 REST batch whose first statement is the writer
//   gate upsert at that exact epoch (same fence as the Worker), so an
//   authority change between the pre-read and the batch aborts the
//   whole publish atomically instead of leaving a partial state. This
//   is a transition guard only; the end state remains retiring this
//   direct-write CLI in favour of a Worker-internal publish interface.
// - Idempotent: re-running with the same desiredStateRef/generation and
//   identical materials is a no-op success; a conflicting existing row
//   fails closed instead of overwriting.
//
// Usage:
//   <token via stdin> node agent/g4/publish-desired-state.mjs \
//     --account <account-id> --db <d1-uuid> --input publish.json
//
// publish.json:
// {
//   "nodeRef": "node-bwh-us-a",
//   "channelRefs": ["channel-bwh-us-a-hy2"],
//   "desiredStateRef": "ds-...",
//   "generation": "gen-...",
//   "expiresAt": "2027-01-01T00:00:00.000Z",
//   "materials": [{ "channelRef": "...", "edgeCredentialRef": "...",
//                   "digest": "<sha256 hex>" }],
//   "credential": { "keyId": "...", "tokenSha256": "<sha256 hex>",
//                   "channelRefs": ["..."] }   // optional
// }

import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;

function fail(message) {
  console.error(JSON.stringify({ status: "error", error: message }));
  process.exit(1);
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    if (!key?.startsWith("--") || argv[i + 1] === undefined) fail(`bad argument ${key}`);
    args[key.slice(2)] = argv[i + 1];
  }
  for (const required of ["account", "db", "input"]) {
    if (!args[required]) fail(`--${required} is required`);
  }
  return args;
}

function validateInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) fail("input must be an object");
  if (!REF_PATTERN.test(input.nodeRef ?? "")) fail("nodeRef is invalid");
  if (!REF_PATTERN.test(input.desiredStateRef ?? "")) fail("desiredStateRef is invalid");
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(input.generation ?? "")) fail("generation is invalid");
  if (!Array.isArray(input.channelRefs) || input.channelRefs.length === 0
      || input.channelRefs.some((ref) => !REF_PATTERN.test(ref))
      || new Set(input.channelRefs).size !== input.channelRefs.length) {
    fail("channelRefs is invalid");
  }
  const expiresMs = Date.parse(input.expiresAt ?? "");
  if (!Number.isFinite(expiresMs) || new Date(expiresMs).toISOString() !== input.expiresAt
      || expiresMs <= Date.now()) {
    fail("expiresAt must be a future ISO timestamp");
  }
  if (!Array.isArray(input.materials) || input.materials.length === 0) {
    fail("materials must be a non-empty array");
  }
  const materialChannels = new Set();
  for (const material of input.materials) {
    if (!input.channelRefs.includes(material?.channelRef)
        || !REF_PATTERN.test(material?.edgeCredentialRef ?? "")
        || !DIGEST_PATTERN.test(material?.digest ?? "")) {
      fail("material entry is invalid");
    }
    materialChannels.add(material.channelRef);
  }
  if (materialChannels.size !== input.channelRefs.length) {
    fail("materials must cover every channelRef");
  }
  if (input.credential !== undefined) {
    const credential = input.credential;
    if (!REF_PATTERN.test(credential?.keyId ?? "")
        || !DIGEST_PATTERN.test(credential?.tokenSha256 ?? "")
        || !Array.isArray(credential?.channelRefs)
        || credential.channelRefs.some((ref) => !input.channelRefs.includes(ref))) {
      fail("credential is invalid (digest only, scoped to channelRefs)");
    }
  }
  return input;
}

// Values inlined into the batch SQL are exactly the validated domain
// above (refs, digests, ISO timestamps, JSON of validated refs); the
// literal encoder still escapes quotes and rejects anything else, so
// no input string can break out of its literal. The D1 REST /query
// endpoint rejects array bodies and params with multiple statements,
// so one multi-statement string is the atomic batch form (proven by
// the c1 D1 REST write transport).
export function sqlLiteral(value) {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error("publish batch value is not a safe string literal");
  }
  return `'${value.replaceAll("'", "''")}'`;
}

export function buildPublishBatch(input, { epoch, now, credentialExists, stateExists }) {
  if (!Number.isSafeInteger(epoch) || epoch < 1 || epoch > 2147483647) {
    throw new Error("publish batch epoch is invalid");
  }
  const lit = sqlLiteral;
  const statements = [
    "INSERT INTO platform_writer_gate (singleton, accepted_epoch) "
      + `VALUES (1, ${epoch}) ON CONFLICT(singleton) `
      + "DO UPDATE SET accepted_epoch = excluded.accepted_epoch",
    "INSERT INTO agent_nodes (node_ref, status, created_at, updated_at) "
      + `VALUES (${lit(input.nodeRef)}, 'active', ${lit(now)}, ${lit(now)}) `
      + "ON CONFLICT(node_ref) DO UPDATE SET status = 'active', "
      + "updated_at = excluded.updated_at",
    ...input.channelRefs.map((channelRef) =>
      "INSERT INTO agent_node_channels (node_ref, channel_ref, status) "
      + `VALUES (${lit(input.nodeRef)}, ${lit(channelRef)}, 'active') `
      + "ON CONFLICT(node_ref, channel_ref) DO UPDATE SET status = 'active'"),
  ];
  if (input.credential && !credentialExists) {
    statements.push(
      "INSERT INTO agent_api_credentials "
      + "(key_id, token_sha256, node_ref, channel_refs_json, status, activated_at, created_at) "
      + `VALUES (${lit(input.credential.keyId)}, ${lit(input.credential.tokenSha256)}, `
      + `${lit(input.nodeRef)}, ${lit(JSON.stringify([...input.credential.channelRefs].sort()))}, `
      + `'active', ${lit(now)}, ${lit(now)}) ON CONFLICT(key_id) DO NOTHING`);
  }
  if (!stateExists) {
    statements.push(
      "UPDATE agent_desired_states SET status = 'superseded' "
      + `WHERE node_ref = ${lit(input.nodeRef)} AND status = 'active'`,
      "INSERT INTO agent_desired_states "
      + "(desired_state_ref, node_ref, generation, status, issued_at, expires_at, created_at) "
      + `VALUES (${lit(input.desiredStateRef)}, ${lit(input.nodeRef)}, ${lit(input.generation)}, `
      + `'active', ${lit(now)}, ${lit(input.expiresAt)}, ${lit(now)})`,
      ...input.materials.map((material) =>
        "INSERT INTO agent_desired_state_materials "
        + "(desired_state_ref, channel_ref, edge_credential_ref, digest) "
        + `VALUES (${lit(input.desiredStateRef)}, ${lit(material.channelRef)}, `
        + `${lit(material.edgeCredentialRef)}, ${lit(material.digest)})`),
    );
  }
  return statements.join(";\n") + ";";
}

async function readStdin() {
  let data = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) data += chunk;
  return data.trim();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const input = validateInput(JSON.parse(await readFile(args.input, "utf8")));
  const token = await readStdin();
  if (token.length < 20) fail("Cloudflare API token missing on stdin");

  const base = `https://api.cloudflare.com/client/v4/accounts/${args.account}/d1/database/${args.db}/query`;
  async function query(sql, params = []) {
    const response = await fetch(base, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ sql, params }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body.success !== true) {
      fail(`D1 query failed: HTTP ${response.status} ${JSON.stringify(body.errors ?? [])}`);
    }
    return body.result?.[0]?.results ?? [];
  }

  const authorityRows = await query(
    "SELECT authority, phase, epoch FROM platform_writer_authority WHERE singleton = 1",
  );
  const authority = authorityRows[0];
  if (!authority || authority.authority !== "D1" || authority.phase !== "D1_ACTIVE") {
    fail("writer authority is not D1/D1_ACTIVE; refusing to publish");
  }

  const now = new Date().toISOString();

  // Conflict pre-reads happen before any write: a conflicting credential
  // or desired state now fails with zero writes, not a partial publish.
  let credentialExists = false;
  if (input.credential) {
    const existing = await query(
      "SELECT token_sha256, node_ref, status FROM agent_api_credentials WHERE key_id = ?",
      [input.credential.keyId],
    );
    if (existing.length > 0
        && (existing[0].token_sha256 !== input.credential.tokenSha256
            || existing[0].node_ref !== input.nodeRef)) {
      fail("credential keyId already exists with a different digest/node; refusing to overwrite");
    }
    credentialExists = existing.length > 0;
  }
  const existingState = await query(
    "SELECT desired_state_ref, generation, status FROM agent_desired_states WHERE desired_state_ref = ?",
    [input.desiredStateRef],
  );
  if (existingState.length > 0 && existingState[0].generation !== input.generation) {
    fail("desiredStateRef already exists with a different generation; refusing to overwrite");
  }

  // One atomic batch, writer gate first at the pre-read epoch.
  await query(buildPublishBatch(input, {
    epoch: authority.epoch,
    now,
    credentialExists,
    stateExists: existingState.length > 0,
  }));

  const readback = await query(
    "SELECT (SELECT COUNT(*) FROM agent_nodes WHERE node_ref = ? AND status = 'active') AS nodes, "
    + "(SELECT COUNT(*) FROM agent_desired_states WHERE desired_state_ref = ? AND status = 'active') AS active_desired, "
    + "(SELECT COUNT(*) FROM agent_desired_state_materials WHERE desired_state_ref = ?) AS materials, "
    + "(SELECT COUNT(*) FROM agent_api_credentials WHERE node_ref = ? AND status = 'active') AS active_credentials",
    [input.nodeRef, input.desiredStateRef, input.desiredStateRef, input.nodeRef],
  );
  console.log(JSON.stringify({
    status: "published",
    nodeRef: input.nodeRef,
    channelRefs: input.channelRefs,
    desiredStateRef: input.desiredStateRef,
    generation: input.generation,
    authorityEpoch: authority.epoch,
    readback: readback[0] ?? null,
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => fail(String(error?.message ?? error)));
}
