// Asynchronous D1 repository for the subscription domain.
//
// Owns platform_entitlements, platform_issuance_requests,
// platform_issued_subscription_links, platform_portal_access_requests,
// platform_portal_edge_credentials, subscription_tenants,
// subscription_temp_links and subscription_artifacts. All access uses
// prepared statements with bound parameters.
//
// Executing methods only (see shared/domain/dal/repository-contracts.mjs):
// each write runs as one atomic D1 batch on the handle this repository
// was constructed with. Callers pass an epoch-fenced handle when the
// write must be gated; where a statement carries a guard, the caller
// supplies the complete guard expression (guardSql/guardArgs, isolation
// marker included) — this repository never evaluates gates itself.
//
// Tenant / temp-link / artifact rows are covered here only by the
// queued-plan expiry extension (extendTenantAndAccessRequestExpiry).
// The Server side already owns the full tenant store
// (server/services/subscriptions/repository.mjs); a Worker-side D1
// tenant/temp-link/artifact repository is deferred to a later batch
// and recorded in docs/DAL_CONTRACT_REGISTRY.md.

const CLOCK = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

const ENTITLEMENT_PROJECTION =
  "id, account_id, plan, status, valid_from, valid_until, " +
  "max_artifacts, max_devices, traffic_limit_bytes, created_at, updated_at";

function toEntitlement(row) {
  return {
    id: row.id,
    accountId: row.account_id,
    plan: row.plan,
    status: row.status,
    validFrom: row.valid_from,
    validUntil: row.valid_until,
    maxArtifacts: row.max_artifacts,
    maxDevices: row.max_devices,
    trafficLimitBytes: row.traffic_limit_bytes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function requireString(value, name) {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`SubscriptionRepository requires a non-empty string ${name}`);
  }
}

export class SubscriptionRepository {
  constructor(db) {
    if (!db || typeof db.prepare !== "function") {
      throw new TypeError("SubscriptionRepository requires a D1Database binding");
    }
    this.db = db;
  }

  async findEntitlementById(entitlementId) {
    const row = await this.db
      .prepare(
        `SELECT ${ENTITLEMENT_PROJECTION} FROM platform_entitlements WHERE id = ?`,
      )
      .bind(entitlementId)
      .first();
    return row ? toEntitlement(row) : null;
  }

  // Generate (or replay) the entitlement for a claimed fulfillment
  // command. The id is deterministic in the command, so a replayed
  // delivery cannot mint a second entitlement: the INSERT only lands
  // when no row with that id exists yet. Returns { created }.
  async createEntitlementIfAbsent({
    entitlementRef,
    accountId,
    plan,
    validFrom,
    validUntil,
    trafficLimitBytes,
    at,
    guardSql,
    guardArgs,
  }) {
    for (const [value, name] of [
      [entitlementRef, "entitlementRef"], [accountId, "accountId"],
      [plan, "plan"], [validFrom, "validFrom"], [validUntil, "validUntil"],
      [at, "at"], [guardSql, "guardSql"],
    ]) requireString(value, name);
    if (!Number.isSafeInteger(trafficLimitBytes) || trafficLimitBytes < 0) {
      throw new TypeError("createEntitlementIfAbsent requires a non-negative integer trafficLimitBytes");
    }
    if (!Array.isArray(guardArgs)) {
      throw new TypeError("createEntitlementIfAbsent requires guardArgs to be an array");
    }
    const results = await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO platform_entitlements(id,account_id,plan,status,valid_from,valid_until,
              max_artifacts,max_devices,traffic_limit_bytes,created_at,updated_at)
            SELECT ?,?,?,'active',?,?,1,1,?,?,?
            WHERE (${guardSql})
              AND NOT EXISTS(SELECT 1 FROM platform_entitlements WHERE id=?)`,
        )
        .bind(
          entitlementRef, accountId, plan, validFrom, validUntil,
          trafficLimitBytes, at, at, ...guardArgs, entitlementRef,
        ),
    ]);
    return { created: Number(results?.[0]?.meta?.changes ?? 0) === 1 };
  }

  // Latest end of another still-running active entitlement for the
  // account (a plan bought while another runs queues behind it).
  // Returns the valid_until string, or null when nothing is queued.
  async findLatestActiveEntitlementEnd({ accountId, excludeId, now }) {
    requireString(accountId, "accountId");
    requireString(excludeId, "excludeId");
    requireString(now, "now");
    const row = await this.db
      .prepare(
        `SELECT MAX(valid_until) AS until
          FROM platform_entitlements
          WHERE account_id=? AND status='active' AND id<>? AND valid_until>?
            AND valid_until<'9000' AND plan NOT LIKE 'offerv_pack_%'`,
      )
      .bind(accountId, excludeId, now)
      .first();
    return row?.until ?? null;
  }

  // Queued-plan promotion candidates: delivered/issued portal requests
  // whose bound entitlement ended, joined to the queued entitlement
  // that is running now. Returns rows ordered by the new entitlement's
  // end, most distant first.
  async findPromotableBindings({ limit }) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 64) {
      throw new TypeError("findPromotableBindings requires an integer limit between 1 and 64");
    }
    const { results } = await this.db
      .prepare(
        `SELECT p.id AS request_id,p.portal_user_ref AS account_id,
            p.entitlement_ref AS old_ref,e.id AS new_ref,
            e.valid_from AS new_from,e.valid_until AS new_until
          FROM platform_portal_access_requests p
          JOIN platform_entitlements old ON old.id=p.entitlement_ref
          JOIN platform_entitlements e ON e.account_id=p.portal_user_ref
            AND e.id<>p.entitlement_ref AND e.status='active'
            AND e.valid_from<=${CLOCK} AND e.valid_until>${CLOCK}
            AND e.valid_until<'9000' AND e.plan NOT LIKE 'offerv_pack_%'
          WHERE p.status IN ('delivered','issued')
            AND old.plan<>'admin_generated_link'
            AND e.plan<>'admin_generated_link'
            AND (old.status<>'active' OR old.valid_until<=${CLOCK})
          ORDER BY e.valid_until DESC,p.id LIMIT ?`,
      )
      .bind(limit)
      .all();
    return results.map((row) => ({
      requestId: row.request_id,
      accountId: row.account_id,
      oldRef: row.old_ref,
      newRef: row.new_ref,
      newFrom: row.new_from,
      newUntil: row.new_until,
    }));
  }

  // Rebind one delivered/issued portal request to the queued
  // entitlement that is running now, extending its validity window to
  // cover the queued plan. Returns the number of rows changed.
  async rebindAccessRequestEntitlement({
    requestId,
    oldRef,
    newRef,
    validUntil,
    now,
    guardSql,
    guardArgs,
  }) {
    for (const [value, name] of [
      [requestId, "requestId"], [oldRef, "oldRef"], [newRef, "newRef"],
      [validUntil, "validUntil"], [now, "now"], [guardSql, "guardSql"],
    ]) requireString(value, name);
    if (!Array.isArray(guardArgs)) {
      throw new TypeError("rebindAccessRequestEntitlement requires guardArgs to be an array");
    }
    const results = await this.db.batch([
      this.db
        .prepare(
          `UPDATE platform_portal_access_requests
            SET entitlement_ref=?,
                valid_until=CASE WHEN valid_until<? THEN ? ELSE valid_until END,
                expires_at=CASE WHEN expires_at<? THEN ? ELSE expires_at END,
                updated_at=?
            WHERE id=? AND entitlement_ref=? AND (${guardSql})`,
        )
        .bind(
          newRef, validUntil, validUntil, validUntil, validUntil,
          now, requestId, oldRef, ...guardArgs,
        ),
    ]);
    return Number(results?.[0]?.meta?.changes ?? 0);
  }

  // Rebind issued issuance requests to the queued entitlement that is
  // running now. Returns the number of rows changed.
  async rebindIssuanceEntitlement({ accountId, oldRef, newRef, now }) {
    for (const [value, name] of [
      [accountId, "accountId"], [oldRef, "oldRef"], [newRef, "newRef"], [now, "now"],
    ]) requireString(value, name);
    const results = await this.db.batch([
      this.db
        .prepare(
          `UPDATE platform_issuance_requests SET entitlement_id=?,updated_at=?
            WHERE account_id=? AND entitlement_id=? AND status='issued'`,
        )
        .bind(newRef, now, accountId, oldRef),
    ]);
    return Number(results?.[0]?.meta?.changes ?? 0);
  }

  // A queued plan must not let the subscription vehicle expire at the
  // predecessor's end: extend the account's delivered portal request
  // and its tenant to cover the queued window. One batch.
  async extendTenantAndAccessRequestExpiry({ accountId, validUntil, now }) {
    for (const [value, name] of [
      [accountId, "accountId"], [validUntil, "validUntil"], [now, "now"],
    ]) requireString(value, name);
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE subscription_tenants SET expires_at=?,updated_at=?
            WHERE expires_at<? AND id IN (SELECT tenant_id
              FROM platform_portal_access_requests
              WHERE portal_user_ref=? AND status IN ('delivered','issued')
                AND tenant_id IS NOT NULL)`,
        )
        .bind(validUntil, now, validUntil, accountId),
      this.db
        .prepare(
          `UPDATE platform_portal_access_requests
            SET valid_until=CASE WHEN valid_until<? THEN ? ELSE valid_until END,
                expires_at=CASE WHEN expires_at<? THEN ? ELSE expires_at END,
                updated_at=?
            WHERE portal_user_ref=? AND status IN ('delivered','issued')`,
        )
        .bind(validUntil, validUntil, validUntil, validUntil, now, accountId),
    ]);
  }
}
