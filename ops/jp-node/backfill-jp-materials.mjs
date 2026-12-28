// Backfill JP channel credential material for existing carriers.
//
// Existing users only hold BWH channel material; per-order rendering
// drops servers the tenant has no material for, so without this
// backfill existing users never see the JP node. New giftcard/Admin
// issuance already enumerates every active registry row, and normal
// coin purchases issue no material at all (live-verified 2026-12-27),
// so this one-shot backfill is the only path for the existing base.
//
// Safety shape:
// - Dry-run by default: SELECTs only, prints counts, mints nothing.
// - --execute requires JP_BACKFILL_CONFIRM=backfill-jp-materials plus
//   Cloudflare D1 credentials and the protector key via env. Values
//   are never printed, logged, or written to disk.
// - Deterministic credential_ref via the existing issuer helper
//   (edgeCredentialRefForOrderChannel), material encrypted with the
//   existing protector (THIRD_PARTY_SUBSCRIPTION_SECRET_KEY), digest
//   shape identical to giftcard issuance. No new crypto.
// - Idempotent and convergent under partial failure: statements run
//   one HTTP query at a time (no transaction), so a crash can leave a
//   material row without its edge row (or vice versa). Before planning,
//   existing material digests are pre-read by deterministic ref,
//   including orphan material rows with no edge row; the edge row then
//   binds the EXISTING digest and no new material is minted. A request
//   whose JP edge row exists but material row is missing gets material
//   bound under the existing ref (same repair as giftcard issuance).
// - Entitlement window: expired entitlements / expired tenants are
//   excluded; not-yet-valid (queued) entitlements are kept, because
//   they still need JP material when their window opens and issuance
//   after registration already covers newer carriers.
// - Batched (default 50 requests/batch), counts only in output.
//
// Preconditions (runbook docs/runbooks/jp-node-onboarding.md):
// 1. JP registry row inserted first (register-node-vultr-jp-01.sql),
//    so new issuance and backfill agree on the channel set.
// 2. Single-writer discipline: D1 is the only production writer; this
//    script writes D1 directly and must run in a window where no other
//    out-of-band D1 write is in flight. It does not touch the writer
//    epoch; Worker writes remain epoch-fenced as usual.
// 3. JP node sync must be running (or start right after) so backfilled
//    users are created on the node; rendering flip comes later.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { edgeCredentialRefForOrderChannel }
  from "../../server/services/edge/order-credential-issuer.mjs";
import { createPortalTotpSecretProtector }
  from "../../shared/domain/security/portal-totp-verifier.mjs";

export const JP_CHANNELS = Object.freeze([
  "channel-vultr-jp-01-vless-reality-tcp",
  "channel-vultr-jp-01-hy2",
  "channel-vultr-jp-01-tuic",
]);

function materialDigest(material) {
  return `sha256:${createHash("sha256").update(material.uuid)
    .update("\0").update(material.password).digest("hex")}`;
}

function randomMaterial() {
  return {
    uuid: randomUUID(),
    password: randomBytes(32).toString("base64url"),
  };
}

// Pure planner: requests = [{requestId, entitlementRef, maxOrdinal}],
// existing = Map<`${requestId}\0${channel}`, {ref, hasMaterial}>,
// orphanMaterials = Map<`${requestId}\0${channel}`, {ref, digest}>
// for material rows already present under the deterministic ref
// (possibly with no edge row yet, after a partial failure). When an
// orphan digest exists the plan binds it (existingDigest) instead of
// minting new material, which is what makes re-runs converge.
// Returns per-request missing channels; no material values here.
export function planBackfill(requests, existing, channels = JP_CHANNELS,
  orphanMaterials = new Map()) {
  const plan = [];
  let alreadyComplete = 0;
  for (const request of requests) {
    const missing = [];
    channels.forEach((channel, index) => {
      const key = `${request.requestId}\0${channel}`;
      const prior = existing.get(key);
      if (prior?.hasMaterial) return;
      const orphan = orphanMaterials.get(key);
      const existingDigest = orphan?.digest ? orphan.digest : null;
      missing.push({
        channel,
        ref: existingDigest ? orphan.ref
          : (prior?.ref
            ?? edgeCredentialRefForOrderChannel(request.requestId, channel)),
        repairOnly: Boolean(prior),
        existingDigest,
        ordinal: (request.maxOrdinal ?? -1) + 1 + index,
      });
    });
    if (missing.length === 0) alreadyComplete += 1;
    else plan.push({ ...request, missing });
  }
  return {
    plan,
    counts: {
      requests: requests.length,
      alreadyComplete,
      toBackfill: plan.length,
      materialRows: plan.reduce((n, r) => n + r.missing.length, 0),
    },
  };
}

// Build parameterised statements for one planned request. `db` is any
// object with prepare(sql).bind(...) (D1 binding shape) so tests can
// use a fake; the CLI adapts the D1 HTTP API to the same shape.
// Material is generated here and only ever leaves inside bound params.
export function buildBackfillStatements(db, planned, {
  protector, at, materialFactory = randomMaterial,
} = {}) {
  const statements = [];
  for (const item of planned.missing) {
    let digest = item.existingDigest || null;
    if (!digest) {
      const material = materialFactory();
      digest = materialDigest(material);
      statements.push(db.prepare(
        `INSERT INTO subscription_credential_materials
           (credential_ref, material_digest, protected_material, created_at, updated_at)
         SELECT ?, ?, ?, ?, ?
          WHERE EXISTS(SELECT 1 FROM platform_entitlements WHERE id=?)
         ON CONFLICT(credential_ref) DO NOTHING`,
      ).bind(item.ref, digest, protector.protect(JSON.stringify(material)),
        at, at, planned.entitlementRef));
    }
    // existingDigest case: orphan material already landed after a
    // partial failure; only the edge row is (re)bound, to that digest.
    if (item.repairOnly) {
      statements.push(db.prepare(
        `UPDATE platform_portal_edge_credentials
            SET edge_credential_ref = ?, edge_material_digest = ?
          WHERE request_id = ? AND edge_channel_ref = ?
            AND EXISTS(SELECT 1 FROM subscription_credential_materials
                        WHERE credential_ref = ? AND material_digest = ?)`,
      ).bind(item.ref, digest, planned.requestId, item.channel,
        item.ref, digest));
    } else {
      statements.push(db.prepare(
        `INSERT INTO platform_portal_edge_credentials
           (request_id, edge_channel_ref, edge_credential_ref,
            edge_material_digest, ordinal)
         SELECT ?, ?, ?, ?, ?
          WHERE EXISTS(SELECT 1 FROM platform_portal_access_requests WHERE id=?)
            AND EXISTS(SELECT 1 FROM subscription_credential_materials
                        WHERE credential_ref = ? AND material_digest = ?)
            AND NOT EXISTS(SELECT 1 FROM platform_portal_edge_credentials
                            WHERE request_id = ? AND edge_channel_ref = ?)`,
      ).bind(planned.requestId, item.channel, item.ref, digest,
        item.ordinal, planned.requestId, item.ref, digest,
        planned.requestId, item.channel));
    }
  }
  return statements;
}

const REQUESTS_SQL = `
  SELECT p.id AS request_id, p.entitlement_ref AS entitlement_ref,
         COALESCE((SELECT MAX(c.ordinal)
                     FROM platform_portal_edge_credentials c
                    WHERE c.request_id = p.id), -1) AS max_ordinal
    FROM platform_portal_access_requests p
    JOIN platform_entitlements e ON e.id = p.entitlement_ref
    JOIN subscription_tenants t ON t.id = p.tenant_id
   WHERE p.status IN ('delivered', 'issued')
     AND e.account_id = p.portal_user_ref
     AND e.status = 'active'
     AND e.valid_until > ?
     AND t.status = 'active'
     AND t.expires_at > ?
   ORDER BY p.id`;

const EXISTING_SQL = `
  SELECT c.request_id AS request_id, c.edge_channel_ref AS channel,
         c.edge_credential_ref AS ref, m.material_digest AS material_digest,
         CASE WHEN m.credential_ref IS NULL THEN 0 ELSE 1 END AS has_material
    FROM platform_portal_edge_credentials c
    LEFT JOIN subscription_credential_materials m
      ON m.credential_ref = c.edge_credential_ref
   WHERE c.edge_channel_ref IN (?, ?, ?)`;

// Minimal D1 HTTP adapter with the prepare/bind shape above. The API
// token comes from env and is only sent to api.cloudflare.com.
export function createD1HttpDb({ accountId, databaseId, apiToken, fetchFn = globalThis.fetch }) {
  const endpoint =
    `https://api.cloudflare.com/client/v4/accounts/${accountId}`
    + `/d1/database/${databaseId}/query`;
  async function query(sql, params) {
    const response = await fetchFn(endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ sql, params }),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok || payload?.success !== true) {
      throw new Error(`D1 query failed: HTTP ${response.status}`);
    }
    return payload.result?.[0] ?? { results: [], meta: {} };
  }
  return {
    prepare(sql) {
      return {
        bind(...params) {
          return {
            sql, params,
            async all() { return query(sql, params); },
            async run() { return query(sql, params); },
          };
        },
        async all() { return query(sql, []); },
      };
    },
    async batch(statements) {
      const results = [];
      for (const statement of statements) {
        results.push(await query(statement.sql, statement.params));
      }
      return results;
    },
  };
}

export async function runBackfill({
  db, execute = false, batchSize = 50, protector = null,
  at = new Date().toISOString(), materialFactory,
} = {}) {
  const { results: requestRows } = await db.prepare(REQUESTS_SQL)
    .bind(at, at).all();
  const requests = (requestRows || []).map((row) => ({
    requestId: row.request_id,
    entitlementRef: row.entitlement_ref,
    maxOrdinal: row.max_ordinal,
  }));
  const { results: existingRows } = await db.prepare(EXISTING_SQL)
    .bind(...JP_CHANNELS).all();
  const existing = new Map((existingRows || []).map((row) => [
    `${row.request_id}\0${row.channel}`,
    { ref: row.ref, hasMaterial: row.has_material === 1 },
  ]));
  // Pre-read material digests under the deterministic refs, including
  // orphan rows whose edge row never landed (partial failure). Without
  // this, a re-run would mint new material whose digest can never
  // match the orphan row and the edge insert would never converge.
  const refToKey = new Map();
  for (const request of requests) {
    for (const channel of JP_CHANNELS) {
      refToKey.set(
        edgeCredentialRefForOrderChannel(request.requestId, channel),
        `${request.requestId}\0${channel}`);
    }
  }
  const orphanMaterials = new Map();
  const refs = [...refToKey.keys()];
  for (let i = 0; i < refs.length; i += 90) {
    const chunk = refs.slice(i, i + 90);
    const placeholders = chunk.map(() => "?").join(", ");
    const { results: materialRows } = await db.prepare(
      `SELECT credential_ref AS ref, material_digest AS digest
         FROM subscription_credential_materials
        WHERE credential_ref IN (${placeholders})`,
    ).bind(...chunk).all();
    for (const row of materialRows || []) {
      const key = refToKey.get(row.ref);
      if (key && row.digest) {
        orphanMaterials.set(key, { ref: row.ref, digest: row.digest });
      }
    }
  }
  const { plan, counts } = planBackfill(requests, existing,
    JP_CHANNELS, orphanMaterials);
  if (!execute) return { dryRun: true, ...counts, batches: 0 };
  if (!protector) throw new Error("protector is required to execute");
  let batches = 0;
  let statementsRun = 0;
  for (let i = 0; i < plan.length; i += batchSize) {
    const slice = plan.slice(i, i + batchSize);
    const statements = slice.flatMap((planned) =>
      buildBackfillStatements(db, planned, { protector, at, materialFactory }));
    await db.batch(statements);
    batches += 1;
    statementsRun += statements.length;
  }
  return { dryRun: false, ...counts, batches, statementsRun };
}

async function main() {
  const execute = process.argv.includes("--execute");
  const batchArg = process.argv.find((a) => a.startsWith("--batch-size="));
  const batchSize = batchArg
    ? Math.max(1, Math.min(200, Number(batchArg.split("=")[1]) || 50)) : 50;
  const required = (name) => {
    const value = String(process.env[name] ?? "").trim();
    if (!value) throw new Error(`${name} is required`);
    return value;
  };
  if (execute && process.env.JP_BACKFILL_CONFIRM !== "backfill-jp-materials") {
    throw new Error(
      "--execute requires JP_BACKFILL_CONFIRM=backfill-jp-materials");
  }
  const db = createD1HttpDb({
    accountId: required("CLOUDFLARE_ACCOUNT_ID"),
    databaseId: required("CONTROL_DB_DATABASE_ID"),
    apiToken: required("CLOUDFLARE_API_TOKEN"),
  });
  const protector = execute
    ? createPortalTotpSecretProtector({
      key: required("THIRD_PARTY_SUBSCRIPTION_SECRET_KEY") })
    : null;
  const result = await runBackfill({ db, execute, batchSize, protector });
  console.log(JSON.stringify({ ok: true, ...result }));
}

if (process.argv[1]
    && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(JSON.stringify({
      ok: false, error: String(error?.message || error).slice(0, 200) }));
    process.exitCode = 1;
  });
}
