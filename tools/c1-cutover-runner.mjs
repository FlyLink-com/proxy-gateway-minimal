#!/usr/bin/env node
// BWH one-shot cutover runner CLI (G1 production entry).
//
// Thin host binding over `server/services/platform/c1/c1-cutover-runner.mjs`:
// reads the handover-channel file, runs the read-side pre-gates (read-only
// source DB + SELECT-only D1 read client), constructs the operator `source`
// from the systemd-presented signer credential, and hands the run to the
// library. Design: `g1-cutover-runner-design-2026-12-06.md` (workspace).
// Base: master 6d4c3770.
//
//   node tools/c1-cutover-runner.mjs run --handoff <file> --out <record.json>
//     --source-db <bwh-sqlite-path> --d1-account <id> --d1-database <uuid>
//     --signer-public-key-file <path> [--api-token-env <NAME>] [--yes]
//
// Without --yes this is a dry run: the pre-gates are evaluated and the
// plan is printed; nothing is locked or committed. The D1 write transport
// is bound by route A (implementation 2026-12-06): the REST write
// transport below speaks the D1 HTTP API, and the signed-receipt adapter
// is built on top of it. The transport is constructed (no I/O) before the
// dry run so the plan reports it as bound; the transport gate still
// exists — an unbound run stops there with
// `c1_cutover_transport_unbound`, exit 2, before any lock is taken.
//
// Logging discipline (CodeQL lesson, #984): stderr carries fixed strings
// only (`CUTOVER_REFUSED` / usage). Error objects are never printed and
// never put in the record: a caught error's message may embed the D1 read
// token. stdout carries exactly one JSON summary line per run, with
// whitelist fields only. The D1 read token comes from the environment and
// is never printed; the source signer private key comes only from the
// systemd credential directory and is never read as a file path here.
import {readFile, writeFile, lstat} from 'node:fs/promises';
import {dirname} from 'node:path';
import {createHash, createPublicKey} from 'node:crypto';
import {createRequire} from 'node:module';
import {createD1ReadClient} from '../server/services/platform/d1-read-client.mjs';
import {createD1RestWriteTransport} from '../server/services/platform/c1/c1-d1-rest-write-transport.mjs';
import {createD1SignedReceiptAdapter} from '../server/services/platform/c1/c1-d1-signed-receipt.mjs';
import {readWriterAuthority} from '../server/services/platform/c1-agent-writer-authority.mjs';
import {protectedC1SourceFactory} from '../server/services/platform/c1/c1-protected-source-factory.mjs';
import {encode} from '../server/services/platform/c1/c1-target-offline.mjs';
import {createOperatorDiagnose} from '../server/services/platform/c1/c1-cutover-operator-host.mjs';
import {
  CUTOVER_OPERATOR_LOCK_PATH,
  CUTOVER_CODES,
  validateCutoverHandoff,
  runC1Cutover,
  buildCutoverRunRecord,
} from '../server/services/platform/c1/c1-cutover-runner.mjs';

const require = createRequire(new URL('../package.json', import.meta.url));
const DB = require('better-sqlite3');

const HEX64 = /^[a-f0-9]{64}$/;
const digest = x => createHash('sha256').update(encode(x)).digest('hex');

const usage = `usage: node tools/c1-cutover-runner.mjs run --handoff <file> --out <record.json> --source-db <path> --d1-account <id> --d1-database <uuid> --signer-public-key-file <path> [--api-token-env <NAME, default CLOUDFLARE_API_TOKEN>] [--yes]`;

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--yes') { args.yes = true; continue; }
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw Object.assign(new Error(`missing value for ${a}`), {exitCode: 1, usage: true});
      args[key] = value;
      i += 1;
      continue;
    }
    throw Object.assign(new Error(`unexpected argument ${a}`), {exitCode: 1, usage: true});
  }
  return args;
}

function fail(code, message) {
  // The message is never printed (see the catch at the bottom): it only
  // travels with the thrown error. stdout/stderr carry fixed strings.
  const error = new Error(message);
  error.exitCode = code;
  throw error;
}

// One JSON summary line on stdout; whitelist fields only.
function summarize(status, recordOut, gates, reportStatus = null) {
  console.log(JSON.stringify({status, report: reportStatus, recordOut, gates}));
}

async function writeRecord(record, out) {
  // 'wx': never overwrite a previous run record. A missing parent
  // directory, an unwritable path, or a race-lost create all fail here.
  await writeFile(out, JSON.stringify(record, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv[0] !== 'run') fail(1, 'first argument must be run');
  const args = parseArgs(argv.slice(1));
  for (const k of ['handoff', 'out', 'source-db', 'd1-account', 'd1-database', 'signer-public-key-file']) {
    if (!args[k]) fail(1, `missing required --${k}`);
  }
  const lockPath = CUTOVER_OPERATOR_LOCK_PATH;
  const person = valid => ({executor: valid?.executor ?? null, reviewer: valid?.reviewer ?? null, approvalRecord: valid?.approvalRecord ?? null});
  const refusedRecord = (code, valid, gates, handoffSha256) => buildCutoverRunRecord({
    lockPath, pid: process.pid, handoffSha256, basis: valid?.basis ?? null, report: null,
    ...person(valid), executedAt: new Date().toISOString(), gates, outcome: `refused:${code}`,
  });
  // Writes the record; on failure prints the fixed record line and
  // returns exit 4. The caller returns that code immediately.
  const finishRecord = async (record, out) => {
    try {
      await writeRecord(record, out);
      return 0;
    } catch {
      console.log(JSON.stringify({step: 'record', status: 'failed'}));
      return 4;
    }
  };
  // Refusal path: write the record, print the summary, return exit 2.
  const refuse = async (code, valid, gates, handoffSha256) => {
    const record = refusedRecord(code, valid, gates, handoffSha256);
    const w = await finishRecord(record, args.out);
    if (w !== 0) return w;
    summarize(`refused:${code}`, args.out, gates);
    console.error('CUTOVER_REFUSED');
    return 2;
  };

  // The record file must not exist before the run starts, and its parent
  // directory must exist now: a record that cannot be written must be
  // caught before `commit` runs, not after an `activated` cutover has
  // already happened with no audit trail. (Writability itself can only
  // be proven by the write; a read-only directory still fails at write
  // time with exit 4 — loud, but after the fact.)
  try {
    await lstat(args.out);
    summarize(`refused:${CUTOVER_CODES.recordExists}`, args.out, []);
    console.error('CUTOVER_REFUSED');
    return 2;
  } catch (e) {
    if (e?.code !== 'ENOENT') { console.error('CUTOVER_REFUSED'); return 4; }
  }
  try {
    const parent = await lstat(dirname(args.out));
    if (!parent.isDirectory()) throw new Error('record parent is not a directory');
  } catch {
    console.log(JSON.stringify({step: 'record', status: 'failed'}));
    return 4;
  }

  // Handoff bytes: unreadable is a usage error (exit 1); present but
  // unparsable is a handoff refusal (exit 2, record still written).
  let bytes;
  try {
    bytes = await readFile(args.handoff);
  } catch {
    fail(1, 'cannot read handoff file');
  }
  const handoffSha256 = createHash('sha256').update(bytes).digest('hex');
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    return refuse(CUTOVER_CODES.handoffInvalid, null, [], handoffSha256);
  }
  let valid;
  try {
    valid = validateCutoverHandoff(parsed);
  } catch {
    return refuse(CUTOVER_CODES.handoffInvalid, null, [], handoffSha256);
  }
  const {basis, pinned} = valid;
  const gates = ['handoff'];

  // Public key file: read and parsed in the pre-gate phase in both modes
  // (a public key is not a secret). A missing or unparsable file stops
  // the run as a source failure; the private key is never read here.
  let publicKey;
  try {
    publicKey = createPublicKey(await readFile(args['signer-public-key-file']));
    if (publicKey?.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519') throw new Error('not an ed25519 public key');
  } catch {
    return refuse(CUTOVER_CODES.sourceUnbound, valid, gates, handoffSha256);
  }

  // Pre-gate: lock state.
  try {
    await lstat(lockPath);
    return refuse(CUTOVER_CODES.lockHeld, valid, gates, handoffSha256);
  } catch (e) {
    if (e?.code !== 'ENOENT') return refuse(CUTOVER_CODES.lockUnreadable, valid, gates, handoffSha256);
  }
  gates.push('lock');

  // Pre-gate: window.
  if (!Number.isSafeInteger(Date.now()) || Date.now() >= basis.expiresAt) {
    return refuse(CUTOVER_CODES.handoffInvalid, valid, gates, handoffSha256);
  }
  gates.push('window');

  // Pre-gate: source state, read-only open (release-lock precedent).
  let sourceDb;
  try {
    sourceDb = new DB(args['source-db'], {readonly: true});
    sourceDb.pragma('query_only=ON');
    const state = readWriterAuthority(sourceDb);
    if (state?.phase !== 'FROZEN' || state?.epoch !== basis.frozenEpoch ||
      (typeof state?.authority === 'string' && state.authority !== 'BWH')) {
      return refuse(CUTOVER_CODES.sourceNotFrozen, valid, gates, handoffSha256);
    }
  } catch (e) {
    if (e?.exitCode !== undefined) throw e;
    return refuse(CUTOVER_CODES.sourceUnreadable, valid, gates, handoffSha256);
  } finally {
    try { sourceDb?.close(); } catch { /* close failure after a read-only open is not a refusal */ }
  }
  gates.push('source');

  // Pre-gate: target state, SELECT-only D1 read client (release-lock
  // precedent). Any query failure is the same refusal as a wrong state:
  // a failed read must never be treated as "target looks fine".
  const tokenEnv = args['api-token-env'] ?? 'CLOUDFLARE_API_TOKEN';
  const token = process.env[tokenEnv];
  if (!token) { console.error('CUTOVER_REFUSED'); fail(1, 'd1 read token is not set'); }
  let preparedSnapshot;
  try {
    const readClient = createD1ReadClient({accountId: args['d1-account'], databaseId: args['d1-database'], token});
    const authRows = await readClient.query('SELECT authority, phase, epoch FROM platform_writer_authority WHERE singleton = 1');
    const gateRows = await readClient.query('SELECT accepted_epoch FROM platform_writer_gate WHERE singleton = 1');
    const eventRows = await readClient.query('SELECT kind, basis, proof, source_proof, prior_epoch, next_epoch FROM c1_target_event WHERE intent = ?', [basis.intent]);
    const returnRows = await readClient.query('SELECT count(*) AS n FROM c1_target_return');
    const auth = authRows?.[0];
    const prepare = (eventRows ?? []).find(e => e?.kind === 'prepare');
    const ok = authRows?.length === 1 && gateRows?.length === 1 && (eventRows ?? []).length === 1 && prepare !== undefined &&
      auth?.authority === 'BWH' && auth?.phase === 'FROZEN' && auth?.epoch === basis.frozenEpoch &&
      gateRows[0]?.accepted_epoch === 0 &&
      typeof prepare?.basis === 'string' && prepare.basis === digest(basis) &&
      typeof prepare?.proof === 'string' && HEX64.test(prepare.proof) &&
      prepare?.source_proof === valid.destination.freezeDigest &&
      prepare?.prior_epoch === basis.initialEpoch && prepare?.next_epoch === basis.frozenEpoch &&
      returnRows?.[0]?.n === 0;
    if (!ok) return refuse(CUTOVER_CODES.targetNotFrozenOrWrong, valid, gates, handoffSha256);
    preparedSnapshot = {target: pinned.target, intent: basis.intent, phase: auth.phase, epoch: auth.epoch, proof: prepare.proof};
  } catch (e) {
    if (e?.exitCode !== undefined) throw e;
    return refuse(CUTOVER_CODES.targetNotFrozenOrWrong, valid, gates, handoffSha256);
  }
  gates.push('target');

  // Write transport (route A): bound after the target pre-gate proves the
  // database holds the expected prepare row. Construction performs no I/O
  // (a config + fetch handle), so the dry run below can truthfully report
  // the transport as bound. The gate itself is still evaluated inside
  // runC1Cutover (gate 2), after the source is constructed. The target
  // UUID must equal the handoff's: a mismatch is a refusal, not a
  // fallback to another database.
  if (args['d1-database'] !== valid.destination.targetUuid) {
    return refuse(CUTOVER_CODES.targetNotFrozenOrWrong, valid, gates, handoffSha256);
  }
  const writeTransport = createD1RestWriteTransport({accountId: args['d1-account'], databaseId: args['d1-database'], token});
  // The receipt adapter is the target the runner's gate 6 reads and the
  // operator's commit writes through. Its `pinned` needs `intent`, which
  // the handoff's `pinned` does not carry; the runner's gate 8 builds the
  // same shape for the delta factory. A handoff whose intent cannot be a
  // receipt-adapter ref is refused as an invalid handoff.
  let target;
  try {
    target = createD1SignedReceiptAdapter({
      pinned: Object.freeze({...valid.pinned, intent: basis.intent}),
      publicKey,
      query: writeTransport.queryRaw,
      queryReturn: writeTransport.queryRaw,
      now: Date.now,
      assureIdentity: async id => id === valid.destination.targetUuid,
    });
  } catch {
    return refuse(CUTOVER_CODES.handoffInvalid, valid, gates, handoffSha256);
  }

  // Dry run: the plan is the deliverable. The write transport is
  // constructed above (no I/O) and reported as bound; no lock is taken,
  // nothing is committed.
  if (!args.yes) {
    console.log(JSON.stringify({dryRun: true, gates, transport: 'bound', intent: basis.intent, target: basis.target, frozenEpoch: basis.frozenEpoch}));
    return 0;
  }

  // Real run: construct the operator `source`. The factory reads the
  // signer private key from the systemd credential directory only; the
  // read-write source handle is opened here, after the pre-gates passed.
  // `readPreparedTarget` returns the pre-gate snapshot (design §4.4);
  // freshness is enforced by the operator's own read and the adapter's
  // `verifyTarget` inside `commit`.
  let db;
  let source;
  try {
    db = new DB(args['source-db'], {fileMustExist: true});
    const makeSource = protectedC1SourceFactory({
      credentialsDirectory: process.env.CREDENTIALS_DIRECTORY, db, snapshotId: basis.snapshot,
      // C1 now-shape fix (2026-12-08): the factory's `now` must return
      // a Date — the coordinator and transitionWriterAuthority call
      // `now().toISOString()`. `Date.now` (a millisecond number) threw
      // at activation (commit re-run 20261209). The receipt adapter's
      // `now` above stays `Date.now`: it needs a millisecond number.
      pinned, expectedPublicKey: publicKey, readReports: () => valid.reports, now: () => new Date(),
    });
    source = makeSource({readPreparedTarget: () => ({...preparedSnapshot})});
  } catch {
    try { db?.close(); } catch { /* already refusing; the close is best-effort */ }
    return refuse(CUTOVER_CODES.sourceUnbound, valid, gates, handoffSha256);
  }

  // Hand over to the library. The write transport (route A) is bound
  // above, so the library passes its transport gate (gate 2) and the run
  // proceeds; an unbound call would still stop there with a record.
  let result;
  try {
    result = await runC1Cutover({
      handoff: valid, source, target, session: writeTransport, lockPath,
      nowMs: Date.now, diagnose: createOperatorDiagnose(), pid: process.pid,
      handoffSha256, confirm: true,
    });
  } finally {
    try { db?.close(); } catch { /* the result already determines the exit code */ }
  }
  const w = await finishRecord(result.record, args.out);
  if (w !== 0) return w;
  summarize(result.status, args.out, result.gates, result.report?.status ?? null);
  if (result.status === 'activated') return 0;
  console.error('CUTOVER_REFUSED');
  if (result.status.startsWith('refused:')) return 2;
  return 3;
}

main().then(code => { process.exitCode = code; }).catch(e => {
  // Fixed lines only. The thrown error object is never printed: its
  // message may embed the D1 read token (CodeQL lesson, #984). Usage
  // errors print the usage text; everything else prints the refusal line.
  if (e?.exitCode === 1) console.error(usage);
  else console.error('CUTOVER_REFUSED');
  process.exitCode = e?.exitCode ?? 1;
});
