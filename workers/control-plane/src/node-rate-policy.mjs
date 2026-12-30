// Node rate policy (配速) phase A backend (2026-12-30).
//
// Design: node-rate-control-design-20261230.md (Yi approved).
// Whole-machine + per-protocol-channel caps per owned node, stored
// as desired rows in platform_node_rate_policy (migration 0041);
// the node agent (phase B) pulls desired, shapes with tc, and
// receipts the readback. A row is only "applied" when the receipt
// revision matches and the readback matches desired within 1 Mbps
// -- command exit code 0 never counts (inherited #798 discipline).
//
// Gates: Admin PUT needs node.write + fresh MFA + admin write gate
// (enforced in admin-node-routes.mjs) AND the node in
// RATE_POLICY_NODE_ALLOWLIST (default empty = all closed, Japan
// grayscales first). Agent surfaces need the per-node D1 token
// scopes rate.read / rate.receipt.write, own node only.
//
// Reserved semantics (design section 9): plan/user
// speed_limit_mbps is the future per-user layer. No column or
// reader exists yet; the contract is fixed here so the plan batch
// lands against it.

import { reconcileOpsAlerts } from "./ops-alerts.mjs";

export const RATE_PROTOCOLS = Object.freeze([
  "all", "vless", "hysteria2", "tuic",
]);
export const RATE_DIRECTIONS = Object.freeze(["in", "out"]);
export const RATE_STATES = Object.freeze([
  "saved", "applying", "applied", "failed", "unknown",
]);
export const RATE_ALLOWLIST_ENV = "RATE_POLICY_NODE_ALLOWLIST";
// Independent kill switch (follow-up review): Admin PUT requires
// RATE_POLICY_ENABLED="true" in addition to the allowlist.
// Default off. Agent desired/receipt stay reachable while off so
// revocation can be delivered and confirmed; desired then reads
// as all-disabled. Stopping rate policy never needs the global
// Admin write gate.
export const RATE_ENABLED_ENV = "RATE_POLICY_ENABLED";
export function ratePolicyEnabled(env = {}) {
  return env[RATE_ENABLED_ENV] === "true";
}
export const RATE_UNKNOWN_AFTER_MS = 5 * 60_000;
export const RATE_ALERT_UNKNOWN_AFTER_MS = 15 * 60_000;
export const RATE_WATCHDOG_MS = 24 * 3600_000;
export const USER_SPEED_LIMIT_SEMANTICS = Object.freeze({
  field: "speed_limit_mbps",
  unit: "Mbps",
  unlimitedValues: Object.freeze([0, null]),
  composition:
    "min(channel cap, machine cap, user speed_limit_mbps); "
    + "unlimited layers do not participate in the min",
  implemented: false,
});

export class RatePolicyError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}
function fail(status, code) {
  throw new RatePolicyError(status, code);
}

export function rateAllowlist(env = {}) {
  const raw = env[RATE_ALLOWLIST_ENV];
  if (typeof raw !== "string" || !raw.trim()) return new Set();
  return new Set(raw.split(",").map((s) => s.trim()).filter(Boolean));
}

function rowKey(protocol, direction) {
  return `${protocol}:${direction}`;
}

export function effectiveRateState(row, nowMs) {
  if (!row) return "saved";
  const updatedMs = Date.parse(row.updated_at ?? "");
  const receiptMs = Date.parse(row.last_receipt_at ?? "");
  if ((row.state === "saved" || row.state === "applying")
      && Number.isFinite(updatedMs)
      && nowMs - updatedMs > RATE_UNKNOWN_AFTER_MS
      && row.revision > 0) {
    return "unknown";
  }
  if (row.state === "applied" && Number.isFinite(receiptMs)
      && nowMs - receiptMs > RATE_ALERT_UNKNOWN_AFTER_MS) {
    return "unknown";
  }
  return row.state;
}

function projectRow(row, nowMs) {
  if (!row) return null;
  return {
    protocol: row.protocol,
    direction: row.direction,
    enabled: row.enabled === 1,
    desiredMbps: row.desired_mbps,
    appliedMbps: row.applied_mbps,
    state: effectiveRateState(row, nowMs),
    storedState: row.state,
    revision: row.revision,
    appliedRevision: row.applied_revision,
    lastReceiptAt: row.last_receipt_at,
    lastError: row.last_error,
    watchdogExpiresAt: row.watchdog_expires_at,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  };
}

function defaultRow(protocol, direction) {
  return {
    protocol, direction, enabled: false, desiredMbps: null,
    appliedMbps: null, state: "saved", storedState: "saved",
    revision: 0, appliedRevision: null, lastReceiptAt: null,
    lastError: null, watchdogExpiresAt: null, updatedBy: null,
    updatedAt: null,
  };
}

async function requireSkeletonNode(db, nodeRef, { writable = false } = {}) {
  if (typeof nodeRef !== "string" || !nodeRef) {
    fail(400, "invalid_node_ref");
  }
  const node = await db.prepare(
    "SELECT node_ref, state FROM platform_node_skeleton WHERE node_ref = ?",
  ).bind(nodeRef).first();
  if (!node) fail(400, "node_not_owned");
  // Acceptance P2: a disabled/retired node must not accept new
  // desired policy even if it is (mis)placed on the allowlist.
  if (writable && (node.state === "disabled" || node.state === "retired")) {
    fail(400, "node_not_active");
  }
  return node;
}

async function policyVersion(db, nodeRef) {
  try {
    const head = await db.prepare(
      "SELECT version FROM platform_node_rate_policy_head WHERE node_ref = ?",
    ).bind(nodeRef).first();
    return head?.version ?? 0;
  } catch {
    return 0;
  }
}

async function policyRows(db, nodeRef) {
  const { results } = await db.prepare(
    `SELECT * FROM platform_node_rate_policy WHERE node_ref = ?
      ORDER BY protocol ASC, direction ASC`,
  ).bind(nodeRef).all();
  return results ?? [];
}

export async function getRatePolicy({ db, env = {}, nodeRef, now }) {
  await requireSkeletonNode(db, nodeRef);
  const nowMs = now instanceof Date ? now.getTime()
    : Date.parse(now ?? "") || Date.now();
  const byKey = new Map((await policyRows(db, nodeRef))
    .map((row) => [rowKey(row.protocol, row.direction), row]));
  const rows = [];
  for (const protocol of RATE_PROTOCOLS) {
    for (const direction of RATE_DIRECTIONS) {
      const row = byKey.get(rowKey(protocol, direction));
      rows.push(row ? projectRow(row, nowMs)
        : defaultRow(protocol, direction));
    }
  }
  return {
    nodeRef,
    grayscale: rateAllowlist(env).has(nodeRef),
    enabled: ratePolicyEnabled(env),
    version: await policyVersion(db, nodeRef),
    rows,
  };
}

export function validateRateRows(rows) {
  if (!Array.isArray(rows) || rows.length !== 8) {
    fail(400, "invalid_rate_policy_rows");
  }
  const seen = new Set();
  const normalized = [];
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      fail(400, "invalid_rate_policy_rows");
    }
    const { protocol, direction, enabled, mbps } = row;
    if (!RATE_PROTOCOLS.includes(protocol)
        || !RATE_DIRECTIONS.includes(direction)
        || typeof enabled !== "boolean") {
      fail(400, "invalid_rate_policy_rows");
    }
    const key = rowKey(protocol, direction);
    if (seen.has(key)) fail(400, "invalid_rate_policy_rows");
    seen.add(key);
    let desired = null;
    if (enabled) {
      const floor = protocol === "all" ? 5 : 1;
      if (!Number.isInteger(mbps) || mbps < floor || mbps > 10000) {
        fail(400, "invalid_rate_mbps");
      }
      desired = mbps;
    } else if (mbps !== undefined && mbps !== null) {
      // 0 never means "cut off" (#798 semantics): closing goes
      // through enabled=false and carries no rate.
      fail(400, "invalid_rate_mbps");
    }
    normalized.push({ protocol, direction, enabled, desiredMbps: desired });
  }
  for (const direction of RATE_DIRECTIONS) {
    const machine = normalized.find(
      (r) => r.protocol === "all" && r.direction === direction);
    if (!machine?.enabled) continue;
    for (const row of normalized) {
      if (row.protocol !== "all" && row.direction === direction
          && row.enabled && row.desiredMbps > machine.desiredMbps) {
        fail(400, "rate_protocol_exceeds_machine");
      }
    }
  }
  return normalized;
}

function auditId() {
  return `naudit-${crypto.randomUUID()}`;
}

export async function putRatePolicy({
  db, env = {}, actorRef, nodeRef, body, now,
}) {
  await requireSkeletonNode(db, nodeRef, { writable: true });
  if (!ratePolicyEnabled(env)) {
    fail(403, "rate_policy_disabled");
  }
  if (!rateAllowlist(env).has(nodeRef)) {
    fail(403, "rate_policy_not_enabled_for_node");
  }
  const rows = validateRateRows(body?.rows);
  const base = body?.baseRevisions;
  if (!base || typeof base !== "object" || Array.isArray(base)) {
    fail(400, "invalid_rate_base_revisions");
  }
  // Whole-order atomicity (follow-up review): the client states
  // the node policy version it based the edit on. The batch first
  // steps the head version to baseVersion + 1; migration 0042's
  // trigger aborts the whole D1 batch unless that is exactly
  // OLD.version + 1, and concurrent first-create collides on the
  // head primary key. No partial rows, no success audit on 409.
  const baseVersion = body?.baseVersion;
  if (!Number.isInteger(baseVersion) || baseVersion < 0) {
    fail(400, "invalid_rate_base_version");
  }
  const at = (now instanceof Date ? now : new Date(now ?? Date.now()))
    .toISOString();
  const existing = new Map((await policyRows(db, nodeRef))
    .map((row) => [rowKey(row.protocol, row.direction), row]));
  for (const row of rows) {
    const key = rowKey(row.protocol, row.direction);
    const current = existing.get(key)?.revision ?? 0;
    if (base[key] !== current) fail(409, "rate_policy_conflict");
  }
  if (baseVersion !== await policyVersion(db, nodeRef)) {
    fail(409, "rate_policy_conflict");
  }
  const statements = [db.prepare(
    `INSERT INTO platform_node_rate_policy_head
       (node_ref, version, updated_by, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(node_ref) DO UPDATE SET
       version = excluded.version,
       updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`,
  ).bind(nodeRef, baseVersion + 1, actorRef, at)];
  const changes = [];
  for (const row of rows) {
    const key = rowKey(row.protocol, row.direction);
    const prev = existing.get(key);
    const prevEnabled = prev ? prev.enabled === 1 : false;
    const prevMbps = prev?.desired_mbps ?? null;
    if (prevEnabled === row.enabled
        && prevMbps === row.desiredMbps
        && prev?.last_error !== "watchdog_released") {
      continue;
    }
    const revision = (prev?.revision ?? 0) + 1;
    changes.push({
      protocol: row.protocol, direction: row.direction,
      from: { enabled: prevEnabled, mbps: prevMbps },
      to: { enabled: row.enabled, mbps: row.desiredMbps },
      revision,
    });
    statements.push(db.prepare(
      `INSERT INTO platform_node_rate_policy
         (id, node_ref, protocol, direction, enabled, desired_mbps,
          applied_mbps, state, revision, applied_revision,
          last_receipt_at, last_error, watchdog_expires_at,
          updated_by, updated_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'saved', ?, ?, ?, NULL, ?, ?, ?, ?)
       ON CONFLICT(node_ref, protocol, direction) DO UPDATE SET
         enabled = excluded.enabled,
         desired_mbps = excluded.desired_mbps,
         state = 'saved',
         revision = excluded.revision,
         last_error = NULL,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at
       WHERE platform_node_rate_policy.revision = ?`,
    ).bind(
      `rate-${nodeRef}-${row.protocol}-${row.direction}`,
      nodeRef, row.protocol, row.direction,
      row.enabled ? 1 : 0, row.desiredMbps,
      prev?.applied_mbps ?? null, revision,
      prev?.applied_revision ?? null, prev?.last_receipt_at ?? null,
      prev?.watchdog_expires_at ?? null, actorRef, at,
      prev?.created_at ?? at, prev?.revision ?? 0,
    ));
  }
  statements.push(db.prepare(
    `INSERT INTO platform_node_audit_log
       (id, node_ref, actor_ref, action, detail_json, created_at)
     VALUES (?, ?, ?, 'rate_policy.save', ?, ?)`,
  ).bind(auditId(), nodeRef, actorRef,
    JSON.stringify({ changes, version: baseVersion + 1 }), at));
  let results;
  try {
    results = await db.batch(statements);
  } catch (error) {
    const message = String(error?.message ?? error);
    if (message.includes("rate_policy_conflict")
        || message.includes("platform_node_rate_policy_head")) {
      fail(409, "rate_policy_conflict");
    }
    throw error;
  }
  // Belt and braces: a row CAS no-op inside a committed batch
  // would mean the head guard was bypassed; surface, never hide.
  let index = 1;
  for (const change of changes) {
    const prev = existing.get(rowKey(change.protocol, change.direction));
    const meta = results[index]?.meta;
    index += 1;
    if (prev && meta && meta.changes === 0) {
      fail(409, "rate_policy_conflict");
    }
  }
  return getRatePolicy({ db, env, nodeRef, now: at });
}

// Agent pull: desired table for own node. Saved rows move to
// applying -- the agent has seen this revision. Two locks keep
// the agent from (re)applying policy it must not:
//  - revoked: kill switch off or node removed from the allowlist
//    => every row reads disabled (explicit revocation to remove
//    tc rules), stored desired is preserved for re-enable, and
//    nothing moves to applying. The agent confirms removal with
//    an applied receipt at readback 0/null.
//  - watchdog_released rows stay locked disabled until a human
//    re-saves (revision bump); the old revision never re-applies
//    itself and the alert persists until then.
export async function agentRateDesired({ db, env = {}, nodeRef, now }) {
  const node = await requireSkeletonNode(db, nodeRef);
  const at = (now instanceof Date ? now : new Date(now ?? Date.now()))
    .toISOString();
  const revoked = !ratePolicyEnabled(env)
    || !rateAllowlist(env).has(nodeRef)
    || node.state === "disabled" || node.state === "retired";
  if (!revoked) {
    await db.prepare(
      `UPDATE platform_node_rate_policy SET state = 'applying'
        WHERE node_ref = ? AND state = 'saved' AND revision > 0
          AND (last_error IS NULL OR last_error != 'watchdog_released')`,
    ).bind(nodeRef).run();
  }
  const policy = await getRatePolicy({ db, env, nodeRef, now: at });
  const rows = policy.rows.map((row) => {
    if (revoked) {
      return { ...row, enabled: false, desiredMbps: null, revoked: true };
    }
    if (row.lastError === "watchdog_released" && row.storedState === "saved") {
      return { ...row, enabled: false, desiredMbps: null, locked: true };
    }
    return row;
  });
  return {
    nodeRef, grayscale: policy.grayscale, enabled: policy.enabled,
    revoked, version: policy.version, rows,
  };
}

const RECEIPT_RESULTS = new Set(["applied", "failed", "watchdog_released"]);
const ERROR_CODE = /^[a-z0-9_]{1,64}$/;

export async function agentRateReceipt({
  db, env = {}, nodeRef, body, now,
}) {
  const node = await requireSkeletonNode(db, nodeRef);
  const rows = body?.rows;
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > 8) {
    fail(400, "invalid_rate_receipt");
  }
  const atDate = now instanceof Date ? now : new Date(now ?? Date.now());
  const at = atDate.toISOString();
  const watchdog = new Date(atDate.getTime() + RATE_WATCHDOG_MS)
    .toISOString();
  const existing = new Map((await policyRows(db, nodeRef))
    .map((row) => [rowKey(row.protocol, row.direction), row]));
  // Revoked must mirror agentRateDesired exactly (acceptance
  // P2): a disabled/retired node's receipt with readback > 0
  // confirms nothing -- only zero/absent readback closes it.
  const revoked = !ratePolicyEnabled(env)
    || !rateAllowlist(env).has(nodeRef)
    || node.state === "disabled" || node.state === "retired";
  const statements = [];
  const outcomes = [];
  const seenReceipts = new Set();
  for (const receipt of rows) {
    if (!receipt || typeof receipt !== "object") {
      fail(400, "invalid_rate_receipt");
    }
    const {
      protocol, direction, appliedRevision, readbackMbps, result,
      errorCode,
    } = receipt;
    if (!RATE_PROTOCOLS.includes(protocol)
        || !RATE_DIRECTIONS.includes(direction)
        || !RECEIPT_RESULTS.has(result)
        || !Number.isInteger(appliedRevision) || appliedRevision < 0
        || !(readbackMbps === null || readbackMbps === undefined
          || (Number.isInteger(readbackMbps)
            && readbackMbps >= 0 && readbackMbps <= 10000))
        || !(errorCode === undefined || errorCode === null
          || (typeof errorCode === "string" && ERROR_CODE.test(errorCode)))) {
      fail(400, "invalid_rate_receipt");
    }
    const key = rowKey(protocol, direction);
    if (seenReceipts.has(key)) fail(400, "invalid_rate_receipt");
    seenReceipts.add(key);
    const prev = existing.get(key);
    if (!prev || appliedRevision !== prev.revision) {
      outcomes.push({ protocol, direction, outcome: "stale" });
      continue;
    }
    let state;
    let appliedMbps = prev.applied_mbps;
    let lastError = null;
    // A watchdog-locked row stays locked whatever receipt
    // arrives (#1210 review): the agent confirming removal with
    // applied/readback 0 (or reporting failed) must not clear
    // the lock and let the next desired pull re-apply the old
    // enabled revision. Only a human re-save (revision bump,
    // last_error cleared in putRatePolicy) unlocks it.
    const locked = prev.last_error === "watchdog_released"
      && prev.state === "saved";
    if (locked) {
      state = "saved";
      appliedMbps = null;
      lastError = "watchdog_released";
    } else if (result === "watchdog_released") {
      state = "saved";
      appliedMbps = null;
      lastError = "watchdog_released";
    } else if (result === "failed") {
      state = "failed";
      lastError = errorCode ?? "apply_failed";
    } else if (revoked) {
      // Revocation confirmation: only an explicit zero/absent
      // readback proves the tc rule is gone. Stored desired is
      // kept; state returns to saved awaiting re-enable + re-save.
      if (readbackMbps === null || readbackMbps === undefined
          || readbackMbps === 0) {
        state = "saved";
        appliedMbps = null;
        lastError = "revoked_confirmed";
      } else {
        state = "failed";
        lastError = "revoke_unconfirmed";
      }
    } else if (prev.enabled === 1) {
      const readback = readbackMbps ?? null;
      // Zero/missing readback never counts as applied, even at
      // desired 1 Mbps where +-1 tolerance would swallow it.
      if (readback !== null && readback >= 1
          && Math.abs(readback - prev.desired_mbps) <= 1) {
        state = "applied";
        appliedMbps = readback;
      } else {
        state = "failed";
        lastError = "readback_mismatch";
      }
    } else if (readbackMbps === null || readbackMbps === undefined
        || readbackMbps === 0) {
      state = "applied";
      appliedMbps = null;
    } else {
      state = "failed";
      lastError = "readback_mismatch";
    }
    outcomes.push({ protocol, direction, outcome: state,
      stmtIndex: statements.length });
    statements.push(db.prepare(
      `UPDATE platform_node_rate_policy
          SET state = ?, applied_mbps = ?,
              applied_revision = CASE WHEN ? = 'applied'
                THEN revision ELSE applied_revision END,
              last_receipt_at = ?, last_error = ?,
              watchdog_expires_at = CASE WHEN ? = 'applied'
                THEN ? ELSE watchdog_expires_at END
        WHERE node_ref = ? AND protocol = ? AND direction = ?
          AND revision = ?`,
    ).bind(state, appliedMbps, state, at, lastError, state, watchdog,
      nodeRef, protocol, direction, appliedRevision));
    // Locked rows receipt every minute; audit only the
    // transition into the lock, never the heartbeat repeats.
    if (!locked && (state === "failed"
        || result === "watchdog_released")) {
      statements.push(db.prepare(
        `INSERT INTO platform_node_audit_log
           (id, node_ref, actor_ref, action, detail_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).bind(auditId(), nodeRef, `node:${nodeRef}`,
        result === "watchdog_released"
          ? "rate_policy.watchdog_released" : "rate_policy.failed",
        JSON.stringify({
          protocol, direction, revision: appliedRevision,
          errorCode: lastError,
        }), at));
    }
  }
  if (statements.length > 0) {
    const results = await db.batch(statements);
    // A revision that moved between pre-read and batch makes the
    // UPDATE a no-op; report stale instead of the inferred state.
    for (const outcome of outcomes) {
      if (outcome.stmtIndex === undefined) continue;
      const meta = results[outcome.stmtIndex]?.meta;
      delete outcome.stmtIndex;
      if (meta && meta.changes === 0) outcome.outcome = "stale";
    }
  }
  const policy = await getRatePolicy({ db, env, nodeRef, now: at });
  return { nodeRef, outcomes, rows: policy.rows };
}

// Alert evaluator: one P1 per node aggregating failed rows,
// unknown-over-15min rows, and watchdog releases awaiting manual
// re-save. Recovery (all rows applied/saved-clean) auto-resolves
// through reconcile.
export async function syncRatePolicyAlerts({
  db, env = {}, now = new Date(), fetchFn,
}) {
  const at = now instanceof Date ? now : new Date(now);
  let rows;
  try {
    const result = await db.prepare(
      "SELECT * FROM platform_node_rate_policy WHERE revision > 0",
    ).all();
    rows = result.results ?? [];
  } catch {
    return { open: 0, skipped: "rate_policy_table_unavailable" };
  }
  const byNode = new Map();
  for (const row of rows) {
    const effective = effectiveRateState(row, at.getTime());
    const unknownSinceMs = row.state === "applied"
      ? Date.parse(row.last_receipt_at ?? "")
      : Date.parse(row.updated_at ?? "");
    const unknownAlert = effective === "unknown"
      && Number.isFinite(unknownSinceMs)
      && at.getTime() - unknownSinceMs > RATE_ALERT_UNKNOWN_AFTER_MS;
    const watchdog = row.last_error === "watchdog_released"
      && row.state === "saved";
    const revokedUnconfirmed = row.enabled === 1
      && row.applied_mbps !== null
      && row.last_error !== "revoked_confirmed"
      && (!ratePolicyEnabled(env) || !rateAllowlist(env).has(row.node_ref));
    if (row.state !== "failed" && !unknownAlert && !watchdog
        && !revokedUnconfirmed) continue;
    const list = byNode.get(row.node_ref) ?? [];
    list.push({
      protocol: row.protocol, direction: row.direction,
      state: watchdog ? "watchdog_released"
        : revokedUnconfirmed ? "revoke_unconfirmed" : effective,
      desiredMbps: row.desired_mbps, errorCode: row.last_error,
    });
    byNode.set(row.node_ref, list);
  }
  const desired = [...byNode.entries()].map(([nodeRef, problems]) => ({
    alertKey: `node_rate_policy:${nodeRef}`,
    kind: "node_rate_policy",
    subjectRef: nodeRef,
    nodeRef,
    severity: "P1",
    payload: { problems },
  }));
  const result = await reconcileOpsAlerts({
    db, env, desired, ownedKinds: ["node_rate_policy"],
    now: at, fetchFn,
  });
  return { desiredCount: desired.length, ...result };
}
