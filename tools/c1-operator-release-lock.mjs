// E4 D-7 manual lock-release entry (E4-IMPL-4).
//
// Releases ONE operator host lock created by createC1HostLock, only after
// the D-7 procedure's §3.1 checks pass. It never writes the target D1, the
// BWH source, or any receipt: the only write is `rmdir <LOCK_PATH>` plus
// the release record file.
//
//   node tools/c1-operator-release-lock.mjs \
//     --lock <path> --record <run-record.json> \
//     --approval <yi-approval-record-id> --executor <name> --reviewer <name> \
//     --source-db <bwh-source-sqlite-path> \
//     --d1-account <account-id> --d1-database <uuid> \
//     [--api-token-env <NAME, default CLOUDFLARE_API_TOKEN>] \
//     [--out <release-record.json>] [--yes] [--no-live-process]
//
// Run record (JSON, written by the cutover runner; no signatures, no
// receipts — only digests):
//   {
//     "lockPath": "<same as --lock>", "pid": 12345,          // pid optional
//     "basis": {"snapshotId","intent","frozenEpoch","initialEpoch","expiresAt", ...},
//     "report": {"status":"stop_unknown","retainLock":true,"trafficOpened":false},
//     "receiptProof": "<hex digest of the signed receipt submitted, or null>",
//     "signedKind": "prepare" | "activate" | null
//   }
//
// Steps (D-7 §3):
//   1. lock status + holder record (printed, no secrets);
//   2. read-back qualification, read-only: target authority/event rows via
//      the D1 read client (SELECT only) + BWH source state via a read-only
//      open of the source SQLite, compared against the record's
//      receiptProof (matches logic) — verdict submitted / not-submitted /
//      unknown. Unknown refuses the release;
//   3. live-process check: a pid recorded as alive refuses; no pid in the
//      record requires --no-live-process (the operator asserts the manual
//      check was done);
//   4. Yi's approval record id, executor, and reviewer are required inputs
//      and are written into the release record;
//   5. `rmdir` only (never `rm -rf`), then verify the directory is gone
//      and a fresh lock can be acquired (mkdir + rmdir probe);
//   6. release record (§3.4) written to --out.
//
// Without --yes the script performs only the read-only checks (1–3) and
// prints what it would do, then exits 0 without releasing.
//
// Exit codes: 0 released (or dry-run plan printed); 1 usage error;
// 2 lock missing or record invalid; 3 refused (live process or read-back
// unknown); 4 release failed.
import {lstat, mkdir, rmdir, readFile, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {createD1ReadClient} from '../server/services/platform/d1-read-client.mjs';
import {readWriterAuthority} from '../server/services/platform/c1-agent-writer-authority.mjs';

const require = createRequire(new URL('../package.json', import.meta.url));
const DB = require('better-sqlite3');

const usage = `usage: node tools/c1-operator-release-lock.mjs --lock <path> --record <run-record.json> --approval <id> --executor <name> --reviewer <name> --source-db <path> --d1-account <id> --d1-database <uuid> [--api-token-env <NAME>] [--out <release-record.json>] [--yes] [--no-live-process]`;

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--yes') { args.yes = true; continue; }
    if (a === '--no-live-process') { args['no-live-process'] = true; continue; }
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`missing value for ${a}`);
      args[key] = value;
      i += 1;
      continue;
    }
    throw new Error(`unexpected argument ${a}`);
  }
  return args;
}

function fail(code, message) {
  const error = new Error(message);
  error.exitCode = code;
  throw error;
}

async function lockStatus(path) {
  let st;
  try { st = await lstat(path); } catch (e) {
    if (e?.code === 'ENOENT') return {exists: false};
    throw e;
  }
  return {
    exists: true,
    isDirectory: st.isDirectory(),
    isSymbolicLink: st.isSymbolicLink(),
    mode: '0o' + (st.mode & 0o777).toString(8),
    mtime: st.mtime.toISOString(),
  };
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (e) { if (e?.code === 'ESRCH') return false; return true; } // EPERM: alive, just not signalable
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  for (const k of ['lock', 'record', 'approval', 'executor', 'reviewer', 'source-db', 'd1-account', 'd1-database', 'out']) {
    if (!args[k]) { console.error(usage); fail(1, `missing required --${k}`); }
  }
  const tokenEnv = args['api-token-env'] ?? 'CLOUDFLARE_API_TOKEN';
  const token = process.env[tokenEnv];
  if (!token) fail(1, `environment variable ${tokenEnv} is not set (the D1 read token; the value is never printed)`);

  // 1. Holder record.
  let record;
  try { record = JSON.parse(await readFile(args.record, 'utf8')); }
  catch (e) { fail(2, `cannot read run record ${args.record}: ${e?.message ?? e}`); }
  const basis = record?.basis;
  if (record?.lockPath !== args.lock) fail(2, `run record lockPath (${String(record?.lockPath)}) does not match --lock (${args.lock})`);
  if (!basis || typeof basis.intent !== 'string' || !Number.isSafeInteger(basis.frozenEpoch) ||
      !Number.isSafeInteger(basis.initialEpoch) || !Number.isSafeInteger(basis.expiresAt)) {
    fail(2, 'run record has no usable basis (intent / frozenEpoch / initialEpoch / expiresAt)');
  }
  if (record?.report?.status !== 'stop_unknown') {
    fail(2, `run record report status is ${String(record?.report?.status)}; this entry only releases locks held by stop_unknown reports`);
  }
  const signedKind = record?.signedKind ?? null;
  if (signedKind !== null && signedKind !== 'prepare' && signedKind !== 'activate') {
    fail(2, `run record signedKind is ${String(signedKind)}; expected prepare, activate, or null`);
  }
  const receiptProof = record?.receiptProof ?? null;
  if (receiptProof !== null && !/^[a-f0-9]{64}$/.test(receiptProof)) fail(2, 'run record receiptProof is not a 64-hex digest');

  const lock = await lockStatus(args.lock);
  console.log(JSON.stringify({step: 'lock', lock, record: {basis, report: record.report, receiptProof, signedKind}}, null, 2));
  if (!lock.exists) fail(2, `lock ${args.lock} does not exist — nothing to release`);
  if (!lock.isDirectory || lock.isSymbolicLink) fail(2, `lock ${args.lock} is not a plain directory — refusing (not removing anything)`);
  if (lock.mode !== '0o700') console.log(`NOTE: lock mode is ${lock.mode}, expected 0o700 (releasing anyway: the directory itself is the lock)`);

  // 3. Live-process check (before the read-back: a live holder must stop us first).
  let liveCheck;
  if (Number.isSafeInteger(record?.pid)) {
    const alive = pidAlive(record.pid);
    liveCheck = {pid: record.pid, alive};
    console.log(JSON.stringify({step: 'live-process', ...liveCheck}, null, 2));
    if (alive) fail(3, `recorded holder pid ${record.pid} is still alive — refusing to release`);
  } else if (args['no-live-process']) {
    liveCheck = {pid: null, operatorAsserted: true};
    console.log(JSON.stringify({step: 'live-process', ...liveCheck}, null, 2));
  } else {
    fail(3, 'run record has no pid and --no-live-process was not given — confirm no cutover process is running, then re-run with --no-live-process');
  }

  // 2. Read-back qualification (read-only).
  const readClient = createD1ReadClient({accountId: args['d1-account'], databaseId: args['d1-database'], token});
  let target, source;
  try {
    const authRows = await readClient.query('SELECT authority, phase, epoch FROM platform_writer_authority WHERE singleton = 1');
    const eventRows = await readClient.query('SELECT kind, proof FROM c1_target_event WHERE intent = ?', [basis.intent]);
    target = {authority: authRows[0] ?? null, events: eventRows};
  } catch (e) {
    fail(3, `target read-back failed (${e?.code ?? e?.message ?? e}) — verdict unknown, refusing to release`);
  }
  try {
    const db = new DB(args['source-db'], {readonly: true});
    try { source = readWriterAuthority(db); } finally { db.close(); }
  } catch (e) {
    fail(3, `source read-back failed (${e?.code ?? e?.message ?? e}) — verdict unknown, refusing to release`);
  }
  const postState = signedKind === 'prepare'
    ? {phase: 'FROZEN', epoch: basis.frozenEpoch}
    : signedKind === 'activate' ? {phase: 'D1_ACTIVE', epoch: basis.frozenEpoch + 1} : null;
  const preState = signedKind === 'prepare'
    ? {phase: 'BWH_ACTIVE', epoch: basis.initialEpoch}
    : signedKind === 'activate' ? {phase: 'FROZEN', epoch: basis.frozenEpoch} : null;
  const sameState = (a, b) => a?.phase === b?.phase && a?.epoch === b?.epoch;
  const kindEvents = signedKind === null ? [] : (target.events ?? []).filter(e => e.kind === signedKind);
  const proofLanded = signedKind !== null && receiptProof !== null &&
    kindEvents.some(e => e.proof === receiptProof);
  const sourceExpected = signedKind === 'prepare' || signedKind === null
    ? {phase: 'FROZEN', epoch: basis.frozenEpoch}
    : {phase: 'D1_ACTIVE', epoch: basis.frozenEpoch + 1};
  const sourceConsistent = sameState(source, sourceExpected);
  let verdict;
  if (signedKind !== null) {
    if (proofLanded && postState && sameState(target.authority, postState) && sourceConsistent) verdict = 'submitted';
    else if (!proofLanded && kindEvents.length === 0 && sameState(target.authority, preState) && sourceConsistent) verdict = 'not-submitted';
    else verdict = 'unknown';
  } else {
    // The run never signed: only "nothing ever landed for this intent"
    // is determinable — target still BWH_ACTIVE/initialEpoch, zero event
    // rows, source still FROZEN. Anything else is unknown.
    const noEvents = (target.events ?? []).length === 0;
    if (noEvents && sameState(target.authority, {phase: 'BWH_ACTIVE', epoch: basis.initialEpoch}) && sourceConsistent) verdict = 'not-submitted';
    else verdict = 'unknown';
  }
  console.log(JSON.stringify({step: 'readback', verdict, target: {phase: target.authority?.phase, epoch: target.authority?.epoch, eventKinds: (target.events ?? []).map(e => e.kind), proofLanded}, source: {phase: source?.phase, epoch: source?.epoch}, sourceConsistent}, null, 2));
  if (verdict === 'unknown') {
    fail(3, 'read-back verdict is unknown (target/source evidence contradicts the record) — refusing to release; escalate to Yi');
  }

  if (!args.yes) {
    console.log(JSON.stringify({step: 'plan', wouldRelease: args.lock, verdict, approval: args.approval, executor: args.executor, reviewer: args.reviewer, note: 'dry run: re-run with --yes to release'}, null, 2));
    return 0;
  }

  // 5. Release: rmdir only — never rm -rf.
  try { await rmdir(args.lock); }
  catch (e) { fail(4, `rmdir ${args.lock} failed: ${e?.code ?? e?.message ?? e}`); }
  const after = await lockStatus(args.lock);
  if (after.exists) fail(4, `lock ${args.lock} still exists after rmdir`);
  // Prove the next acquisition works (mkdir + rmdir probe).
  let nextAcquirable = false;
  try { await mkdir(args.lock, {mode: 0o700}); await rmdir(args.lock); nextAcquirable = true; }
  catch { nextAcquirable = false; }

  // 6. Release record (D-7 §3.4).
  const releaseRecord = {
    lockPath: args.lock,
    basis,
    report: record.report,
    receiptProof,
    signedKind,
    readbackVerdict: verdict,
    checks: {
      lock,
      holderRecord: {pid: record?.pid ?? null, liveCheck},
      readback: {
        target: {phase: target.authority?.phase, epoch: target.authority?.epoch, eventKinds: (target.events ?? []).map(e => e.kind), proofLanded},
        source: {phase: source?.phase, epoch: source?.epoch},
        sourceConsistent,
      },
    },
    executor: args.executor,
    reviewer: args.reviewer,
    approver: 'Yi',
    approvalRecord: args.approval,
    executedAt: new Date().toISOString(),
    postRelease: {lockGone: !after.exists, nextLockAcquirable: nextAcquirable},
  };
  await writeFile(args.out, JSON.stringify(releaseRecord, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify({step: 'released', lockPath: args.lock, verdict, postRelease: releaseRecord.postRelease, recordOut: args.out}, null, 2));
  if (!nextAcquirable) fail(4, 'lock released but the next-acquisition probe failed — investigate before the next cutover run');
  return 0;
}

main().then(code => { process.exitCode = code; }).catch(e => {
  // The error message may embed the API token (e.g. a failed D1 call
  // echoing it); never print the token value itself.
  let tokenValue = '';
  try {
    const tokenEnv = parseArgs(process.argv.slice(2))['api-token-env'] ?? 'CLOUDFLARE_API_TOKEN';
    tokenValue = process.env[tokenEnv] ?? '';
  } catch { tokenValue = process.env.CLOUDFLARE_API_TOKEN ?? ''; }
  const text = String(e?.message ?? e);
  const safe = tokenValue ? text.split(tokenValue).join('[REDACTED]') : text;
  console.error(`REFUSED: ${safe}`);
  process.exitCode = e?.exitCode ?? 1;
});
