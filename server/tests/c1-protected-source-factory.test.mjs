// protectedC1SourceFactory credential-file mode tests.
//
// Background: the factory (server/services/platform/c1/
// c1-protected-source-factory.mjs) only accepts a signer credential file
// with no group/other permission bits. systemd presents LoadCredential to a
// non-root service user as root-owned 0440, so the cutover unit (User=
// proxy-gateway) is refused with `c1_signer_file_invalid`, while root
// passes the factory but fails the D-7 host-lock parent check (the lock
// parent is 0700, owned by proxy-gateway, uid 999). No uid satisfies both.
//
// Evidence (live, 2026-12-07, read-only systemd-run probe as
// proxy-gateway, stat only, contents never read): the presented file is
// owner root (uid 0), group root (gid 0), mode 0440, 119 bytes, regular
// file; its ACL is exactly `user::r--, user:proxy-gateway:r--,
// group::---, mask::r--, other::---`, i.e. only root and the service user
// can read it. The relaxation accepts exactly that presentation: mode
// 0440, owner uid 0, group gid 0.
//
// Part A pins the mode decision itself (`isSignerCredentialModeAcceptable`,
// same file, no filesystem access): it runs everywhere, including CI.
// Part B drives the real factory end to end with real credential files
// under /run/credentials/; creating those fixtures needs root, so Part B
// skips with a stated reason when not root (CI runs it as the `runner`
// user). Part B case (a) is the behavioural red/green: on master it fails
// with `c1_signer_file_invalid`, on the fixed factory it passes.
import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {chmodSync, chownSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import * as factoryModule from '../services/platform/c1/c1-protected-source-factory.mjs';

const {protectedC1SourceFactory} = factoryModule;
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

// Synthetic stat-like object: only mode/uid/gid feed the decision.
const statLike = ({mode, uid, gid}) => ({mode, uid, gid});

test('mode predicate is exported by the factory module', () => {
  assert.equal(typeof factoryModule.isSignerCredentialModeAcceptable, 'function');
});

test('Part A (a): root-owned 0440 is acceptable', () => {
  const accept = factoryModule.isSignerCredentialModeAcceptable;
  assert.equal(accept(statLike({mode: 0o100440, uid: 0, gid: 0})), true);
  assert.equal(accept(statLike({mode: 0o440, uid: 0, gid: 0})), true);
});

test('Part A (b): 0440 with a non-root owner or a non-root group is rejected', () => {
  const accept = factoryModule.isSignerCredentialModeAcceptable;
  assert.equal(accept(statLike({mode: 0o100440, uid: 1000, gid: 1000})), false);
  assert.equal(accept(statLike({mode: 0o100440, uid: 0, gid: 1000})), false);
  assert.equal(accept(statLike({mode: 0o100440, uid: 1000, gid: 0})), false);
});

test('Part A (c): 0400 and 0600 still pass (no group/other bits)', () => {
  const accept = factoryModule.isSignerCredentialModeAcceptable;
  assert.equal(accept(statLike({mode: 0o100400, uid: 1000, gid: 1000})), true);
  assert.equal(accept(statLike({mode: 0o100400, uid: 0, gid: 0})), true);
  assert.equal(accept(statLike({mode: 0o100600, uid: 1000, gid: 1000})), true);
});

test('Part A (d): 0666 / 0644 / 0640 / 0444 / 0004 are rejected', () => {
  const accept = factoryModule.isSignerCredentialModeAcceptable;
  assert.equal(accept(statLike({mode: 0o100666, uid: 0, gid: 0})), false);
  assert.equal(accept(statLike({mode: 0o100644, uid: 0, gid: 0})), false);
  assert.equal(accept(statLike({mode: 0o100640, uid: 0, gid: 0})), false);
  assert.equal(accept(statLike({mode: 0o100444, uid: 0, gid: 0})), false);
  assert.equal(accept(statLike({mode: 0o100004, uid: 0, gid: 0})), false);
});

test('Part A: setuid / setgid / sticky bits are not smuggled in with 0440', () => {
  const accept = factoryModule.isSignerCredentialModeAcceptable;
  assert.equal(accept(statLike({mode: 0o104440, uid: 0, gid: 0})), false);
  assert.equal(accept(statLike({mode: 0o102440, uid: 0, gid: 0})), false);
  assert.equal(accept(statLike({mode: 0o101440, uid: 0, gid: 0})), false);
});

// --- Part B: real factory, real credential files (needs root) ---

function makeKeypair() {
  const {publicKey, privateKey} = generateKeyPairSync('ed25519');
  return {publicKey, privatePem: privateKey.export({type: 'pkcs8', format: 'pem'})};
}

function writeCredentialFile({mode, uid, gid, privatePem}) {
  const dir = mkdtempSync('/run/credentials/c1-factory-test-');
  const file = join(dir, 'source-signer');
  writeFileSync(file, privatePem);
  if (typeof uid === 'number' && typeof gid === 'number') chownSync(file, uid, gid);
  chmodSync(file, mode);
  return dir;
}

function callFactory(dir, publicKey) {
  return protectedC1SourceFactory({
    credentialsDirectory: dir,
    db: null,
    snapshotId: 'c1-factory-test',
    pinned: {},
    expectedPublicKey: publicKey,
  });
}

const rootSkip = !isRoot && 'requires root to create /run/credentials fixtures';

test('Part B (a): root-owned 0440 credential passes the factory', {skip: rootSkip}, () => {
  const {publicKey, privatePem} = makeKeypair();
  const dir = writeCredentialFile({mode: 0o440, uid: 0, gid: 0, privatePem});
  try {
    assert.equal(typeof callFactory(dir, publicKey), 'function');
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('Part B (b): non-root-owned 0440 credential is refused with c1_signer_file_invalid', {skip: rootSkip}, () => {
  const {publicKey, privatePem} = makeKeypair();
  for (const [uid, gid] of [[1000, 1000], [0, 1000]]) {
    const dir = writeCredentialFile({mode: 0o440, uid, gid, privatePem});
    try {
      assert.throws(() => callFactory(dir, publicKey), {message: 'c1_signer_file_invalid'});
    } finally {
      rmSync(dir, {recursive: true, force: true});
    }
  }
});

test('Part B (c): 0400 credential still passes the factory', {skip: rootSkip}, () => {
  const {publicKey, privatePem} = makeKeypair();
  const dir = writeCredentialFile({mode: 0o400, uid: 0, gid: 0, privatePem});
  try {
    assert.equal(typeof callFactory(dir, publicKey), 'function');
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('Part B (d): 0666 / 0644 credentials are refused with c1_signer_file_invalid', {skip: rootSkip}, () => {
  const {publicKey, privatePem} = makeKeypair();
  for (const mode of [0o666, 0o644]) {
    const dir = writeCredentialFile({mode, uid: 0, gid: 0, privatePem});
    try {
      assert.throws(() => callFactory(dir, publicKey), {message: 'c1_signer_file_invalid'});
    } finally {
      rmSync(dir, {recursive: true, force: true});
    }
  }
});
