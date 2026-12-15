import {createHash, sign} from 'node:crypto';
import {createReadOnlyMaterialHandoffControlStore} from '../../edge/material-handoff-readonly-control-store.mjs';
import {publishMap} from './c1-agent-table-scope.mjs';

const validRef = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const hex = /^[0-9a-f]{64}$/;
// Keep in step with the pinned Worker receipt contract.
const MAX_MATERIALS_PER_CHANNEL = 32;
const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const root = 'c1-agent-publication-v1';
function stop(code) { throw Object.assign(new Error(code), {code}); }
function date(value) {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== value) stop('publication_invalid_time');
  return ms;
}
function refs(values) {
  if (!Array.isArray(values) || !values.length || values.some(v => typeof v !== 'string' || !validRef.test(v))
      || new Set(values).size !== values.length) stop('publication_invalid_scope');
  return [...values].sort();
}
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Candidate is intentionally local-only. No target handle, credential store, raw material or network.
export function buildAgentPublicationCandidate({mode, dbPath, scope, basis, key, findVerifiedMaterial}) {
  if (mode !== 'local-rehearsal') stop('publication_local_only');
  if (!scope || !validRef.test(scope.nodeRef ?? '') || scope.providerRef !== 'provider-bwh')
    stop('publication_invalid_scope');
  const channels = refs(scope.channelRefs);
  if (!basis || !validRef.test(basis.snapshotId ?? '') || !hex.test(basis.snapshotDigest ?? '')
      || !hex.test(basis.releaseDigest ?? '') || !validRef.test(basis.targetRef ?? '')
      || !Number.isSafeInteger(basis.epoch) || basis.epoch < 1 || basis.phase !== 'FROZEN'
      || key?.asymmetricKeyType !== 'ed25519' || key.type !== 'private'
      || typeof findVerifiedMaterial !== 'function') stop('publication_missing_evidence');
  const cutoff = date(basis.cutoff);
  const store = createReadOnlyMaterialHandoffControlStore({dbPath});
  try {
    return store.readSnapshot(() => {
      const node = store.getEdgeRegisteredNode(scope.nodeRef);
      if (node?.status !== 'active' || node.providerRef !== scope.providerRef) stop('publication_node_not_active');
      if (!equal(refs(node.channelRefs), channels)) stop('publication_channel_mismatch');
      if (date(node.registeredAt) > date(node.updatedAt) || date(node.updatedAt) > cutoff)
        stop('publication_node_outside_cutoff');

      const revisions = [], materials = [];
      const seen = new Set();
      let expiry = Infinity;
      for (const channelRef of channels) {
        let desired;
        try {
          desired = store.getLatestEdgeDesiredStateForChannel(channelRef, {nodeRef: scope.nodeRef,
            requireComplete: true, asOfMs: cutoff});
        } catch {
          stop('publication_source_incomplete');
        }
        if (!desired || desired.nodeRef !== scope.nodeRef || !equal(desired.channelRefs, [channelRef])
            || !validRef.test(desired.generation) || !validRef.test(desired.desiredStateRef)
            || desired.lifecycleRevisionSafe !== true || !desired.materialDigests.length)
          stop('publication_source_incomplete');
        if (desired.materialDigests.length > MAX_MATERIALS_PER_CHANNEL) stop('publication_channel_material_limit');
        const expires = date(desired.validUntil);
        if (expires <= cutoff) stop('publication_source_expired');
        expiry = Math.min(expiry, expires);
        revisions.push([channelRef, desired.desiredStateRef, desired.generation]);
        for (const material of desired.materialDigests) {
          const {edgeCredentialRef, digest} = material;
          if (material.channelRef !== channelRef || !validRef.test(edgeCredentialRef) || edgeCredentialRef.includes('..') ||
              !/^sha256:[0-9a-f]{64}$/.test(digest) || seen.has(edgeCredentialRef))
            stop('publication_invalid_source_material');
          // The two hashes are not interchangeable. BWH hashes uuid + NUL + password;
          // G4 hashes the exact bytes resolved by Agent. Only an independently verified
          // reference-to-bytes attestation may supply the latter.
          const attested = findVerifiedMaterial({nodeRef: scope.nodeRef, channelRef, edgeCredentialRef,
            sourceDigest: digest, snapshotDigest: basis.snapshotDigest});
          if (!attested || attested.nodeRef !== scope.nodeRef || attested.channelRef !== channelRef
              || attested.edgeCredentialRef !== edgeCredentialRef || attested.sourceDigest !== digest
              || attested.snapshotDigest !== basis.snapshotDigest || !hex.test(attested.g4Digest ?? ''))
            stop('publication_material_unverified');
          seen.add(edgeCredentialRef);
          materials.push({channelRef, edgeCredentialRef, digest: attested.g4Digest});
        }
      }
      const expiresAt = new Date(expiry).toISOString();
      const nodeRef = scope.nodeRef;
      const generation = 'g4_' + sha([root, nodeRef, revisions, materials, expiresAt, basis.cutoff]);
      const stateRef = 'desired_' + generation;
      const rows = {
        agent_nodes: [{node_ref: nodeRef, status: 'active', created_at: node.registeredAt, updated_at: node.updatedAt}],
        agent_node_channels: channels.map(channel_ref => ({node_ref: nodeRef, channel_ref, status: 'active'})),
        agent_desired_states: [{desired_state_ref: stateRef, node_ref: nodeRef, generation, status: 'active',
          issued_at: basis.cutoff, expires_at: expiresAt, created_at: basis.cutoff}],
        agent_desired_state_materials: materials.map(x => ({desired_state_ref: stateRef,
          edge_credential_ref: x.edgeCredentialRef, channel_ref: x.channelRef, digest: x.digest})),
      };
      if (!equal(Object.keys(rows), Object.keys(publishMap))) stop('publication_scope_drift');
      for (const [table, values] of Object.entries(rows)) {
        const {pk,columns} = publishMap[table];
        if (values.some(x => !equal(Object.keys(x).sort(), [...pk,...columns].sort()))) stop('publication_scope_drift');
      }
      const payload = {kind: root, mode, source: 'BWH', phase: basis.phase, epoch: basis.epoch,
        snapshotId: basis.snapshotId, snapshotDigest: basis.snapshotDigest, cutoff: basis.cutoff,
        targetRef: basis.targetRef, releaseDigest: basis.releaseDigest, rows};
      const bytes = Buffer.from(JSON.stringify(payload));
      return {payload, digest: sha(payload), signature: sign(null, bytes, key).toString('base64url')};
    });
  } finally {
    store.close();
  }
}
