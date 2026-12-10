import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { assertWritable } from "../platform/single-writer-authority.mjs";

function ensureParentDirectory(dbPath) {
  if (dbPath && dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
}

function mapTenant(row) {
  if (!row) return null;
  return {
    id: row.id,
    displayName: row.display_name,
    status: row.status,
    expiresAt: row.expires_at,
    note: row.note,
    nodeId: row.node_id,
    credentialMode: row.credential_mode,
    tokenPrefix: row.token_prefix,
    lastUsedAt: row.last_used_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapTenantAuth(row) {
  if (!row) return null;
  return {
    ...mapTenant(row),
    tokenHash: row.token_hash
  };
}

function mapTempLink(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    tokenPrefix: row.token_prefix,
    expiresAt: row.expires_at,
    usedAt: row.used_at,
    createdAt: row.created_at
  };
}

function mapTempLinkAuth(row) {
  if (!row) return null;
  return {
    id: row.temp_id,
    tenantId: row.temp_tenant_id,
    tokenHash: row.temp_token_hash,
    tokenPrefix: row.temp_token_prefix,
    expiresAt: row.temp_expires_at,
    usedAt: row.temp_used_at,
    createdAt: row.temp_created_at,
    tenant: mapTenantAuth({
      id: row.tenant_id,
      display_name: row.display_name,
      status: row.status,
      expires_at: row.tenant_expires_at,
      note: row.note,
      node_id: row.node_id,
      credential_mode: row.credential_mode,
      token_hash: row.tenant_token_hash,
      token_prefix: row.tenant_token_prefix,
      last_used_at: row.last_used_at,
      created_at: row.tenant_created_at,
      updated_at: row.updated_at
    })
  };
}

function mapArtifact(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    artifactPrefix: row.artifact_prefix,
    status: row.status,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    rotatedAt: row.rotated_at,
    revokedAt: row.revoked_at,
    refreshCount: row.refresh_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapArtifactAuth(row) {
  if (!row) return null;
  return {
    ...mapArtifact(row),
    artifactHash: row.artifact_hash,
    boundIpPrefixHash: row.bound_ip_prefix_hash,
    boundUserAgentHash: row.bound_user_agent_hash,
    tenant: mapTenantAuth({
      id: row.tenant_id,
      display_name: row.display_name,
      status: row.tenant_status,
      expires_at: row.tenant_expires_at,
      note: row.tenant_note,
      node_id: row.tenant_node_id,
      credential_mode: row.tenant_credential_mode,
      token_hash: row.tenant_token_hash,
      token_prefix: row.tenant_token_prefix,
      last_used_at: row.tenant_last_used_at,
      created_at: row.tenant_created_at,
      updated_at: row.tenant_updated_at
    })
  };
}

export function createSqliteSubscriptionStore({ dbPath, database } = {}) {
  if (!database && !dbPath) {
    throw new Error("dbPath or database is required");
  }

  ensureParentDirectory(dbPath);
  const ownsDatabase = !database;
  const db = database ?? new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 2000");
  db.exec(`
    create table if not exists subscription_tenants (
      id text primary key,
      display_name text not null,
      status text not null check (status in ('active', 'disabled')),
      expires_at text not null,
      note text not null default '',
      node_id text not null,
      credential_mode text not null check (credential_mode in ('shared-node')),
      token_hash text not null,
      token_prefix text not null,
      last_used_at text,
      created_at text not null,
      updated_at text not null
    );

    create unique index if not exists subscription_tenants_token_hash_idx
      on subscription_tenants(token_hash);
    create index if not exists subscription_tenants_status_idx
      on subscription_tenants(status);
    create index if not exists subscription_tenants_expires_at_idx
      on subscription_tenants(expires_at);

    create table if not exists subscription_audit_events (
      id text primary key,
      action text not null,
      tenant_id text,
      actor text not null,
      created_at text not null,
      metadata_json text not null default '{}'
    );

    create table if not exists subscription_temp_links (
      id text primary key,
      tenant_id text not null references subscription_tenants(id) on delete cascade,
      token_hash text not null,
      token_prefix text not null,
      expires_at text not null,
      used_at text,
      created_at text not null
    );

    create unique index if not exists subscription_temp_links_token_hash_idx
      on subscription_temp_links(token_hash);
    create index if not exists subscription_temp_links_tenant_id_idx
      on subscription_temp_links(tenant_id);
    create index if not exists subscription_temp_links_expires_at_idx
      on subscription_temp_links(expires_at);

    create table if not exists subscription_artifacts (
      id text primary key,
      tenant_id text not null references subscription_tenants(id) on delete cascade,
      artifact_hash text not null,
      artifact_prefix text not null,
      status text not null check (status in ('active', 'suspicious', 'revoked', 'rotated')),
      first_seen_at text,
      last_seen_at text,
      rotated_at text,
      revoked_at text,
      bound_ip_prefix_hash text,
      bound_user_agent_hash text,
      recent_ip_hashes_json text not null default '[]',
      recent_user_agent_hashes_json text not null default '[]',
      refresh_count integer not null default 0,
      created_at text not null,
      updated_at text not null
    );

    create unique index if not exists subscription_artifacts_hash_idx
      on subscription_artifacts(artifact_hash);
    create index if not exists subscription_artifacts_tenant_id_idx
      on subscription_artifacts(tenant_id);
    create index if not exists subscription_artifacts_status_idx
      on subscription_artifacts(status);
  `);

  function listTenants() {
    return db.prepare(`
      select * from subscription_tenants
      order by created_at desc, display_name asc
    `).all().map(mapTenant);
  }

  function getTenant(id) {
    return mapTenant(db.prepare("select * from subscription_tenants where id = ?").get(id));
  }

  function findTenantByTokenHash(tokenHash) {
    return mapTenantAuth(db.prepare("select * from subscription_tenants where token_hash = ?").get(tokenHash));
  }

  function createTenant(input) {
    assertWritable(db); // P0-2 phase fence: BWH writes only while BWH_ACTIVE.
    db.prepare(`
      insert into subscription_tenants (
        id, display_name, status, expires_at, note, node_id, credential_mode,
        token_hash, token_prefix, last_used_at, created_at, updated_at
      ) values (
        @id, @displayName, @status, @expiresAt, @note, @nodeId, @credentialMode,
        @tokenHash, @tokenPrefix, null, @now, @now
      )
    `).run(input);
    return getTenant(input.id);
  }

  function renewTenant(id, { expiresAt, now }) {
    assertWritable(db); // P0-2 phase fence: BWH writes only while BWH_ACTIVE.
    const row = db.prepare(`
      update subscription_tenants
      set
        expires_at = case when expires_at < @expiresAt then @expiresAt else expires_at end,
        updated_at = case when expires_at < @expiresAt then @now else updated_at end
      where id = @id and status = 'active'
      returning *
    `).get({ id, expiresAt, now });
    return mapTenant(row);
  }

  function setTenantNode(id, { nodeId, now }) {
    assertWritable(db); // P0-2 phase fence: BWH writes only while BWH_ACTIVE.
    const result = db.prepare(`
      update subscription_tenants
      set node_id = ?, updated_at = ?
      where id = ?
    `).run(nodeId, now, id);
    return result.changes === 1 ? getTenant(id) : null;
  }

  function setTenantStatus(id, { status, now }) {
    assertWritable(db); // P0-2 phase fence: BWH writes only while BWH_ACTIVE.
    const result = db.prepare(`
      update subscription_tenants
      set status = ?, updated_at = ?
      where id = ?
    `).run(status, now, id);
    return result.changes === 1 ? getTenant(id) : null;
  }

  function resetTenantToken(id, { tokenHash, tokenPrefix, now }) {
    assertWritable(db); // P0-2 phase fence: BWH writes only while BWH_ACTIVE.
    const result = db.prepare(`
      update subscription_tenants
      set token_hash = ?, token_prefix = ?, updated_at = ?
      where id = ?
    `).run(tokenHash, tokenPrefix, now, id);
    return result.changes === 1 ? getTenant(id) : null;
  }

  function markLastUsed(id, { now }) {
    assertWritable(db); // P0-2 phase fence: BWH writes only while BWH_ACTIVE.
    const result = db.prepare(`
      update subscription_tenants
      set last_used_at = ?, updated_at = ?
      where id = ?
    `).run(now, now, id);
    return result.changes === 1 ? getTenant(id) : null;
  }

  function createTempLink(input) {
    assertWritable(db); // P0-2 phase fence: BWH writes only while BWH_ACTIVE.
    db.prepare(`
      insert into subscription_temp_links (
        id, tenant_id, token_hash, token_prefix, expires_at, used_at, created_at
      ) values (
        @id, @tenantId, @tokenHash, @tokenPrefix, @expiresAt, null, @now
      )
    `).run(input);
    return mapTempLink(db.prepare("select * from subscription_temp_links where id = ?").get(input.id));
  }

  function findTempLinkByTokenHash(tokenHash) {
    return mapTempLinkAuth(db.prepare(`
      select
        l.id as temp_id,
        l.tenant_id as temp_tenant_id,
        l.token_hash as temp_token_hash,
        l.token_prefix as temp_token_prefix,
        l.expires_at as temp_expires_at,
        l.used_at as temp_used_at,
        l.created_at as temp_created_at,
        t.id as tenant_id,
        t.display_name,
        t.status,
        t.expires_at as tenant_expires_at,
        t.note,
        t.node_id,
        t.credential_mode,
        t.token_hash as tenant_token_hash,
        t.token_prefix as tenant_token_prefix,
        t.last_used_at,
        t.created_at as tenant_created_at,
        t.updated_at
      from subscription_temp_links l
      join subscription_tenants t on t.id = l.tenant_id
      where l.token_hash = ?
    `).get(tokenHash));
  }

  function markTempLinkUsed(id, { now }) {
    assertWritable(db); // P0-2 phase fence: BWH writes only while BWH_ACTIVE.
    const result = db.prepare(`
      update subscription_temp_links
      set used_at = ?
      where id = ?
    `).run(now, id);

    if (result.changes !== 1) {
      return null;
    }

    return mapTempLink(db.prepare("select * from subscription_temp_links where id = ?").get(id));
  }

  function createArtifact(input) {
    assertWritable(db); // P0-2 phase fence: BWH writes only while BWH_ACTIVE.
    db.prepare(`
      insert into subscription_artifacts (
        id, tenant_id, artifact_hash, artifact_prefix, status,
        first_seen_at, last_seen_at, rotated_at, revoked_at,
        bound_ip_prefix_hash, bound_user_agent_hash,
        recent_ip_hashes_json, recent_user_agent_hashes_json,
        refresh_count, created_at, updated_at
      ) values (
        @id, @tenantId, @artifactHash, @artifactPrefix, @status,
        null, null, null, null,
        null, null,
        '[]', '[]',
        0, @now, @now
      )
    `).run(input);
    return mapArtifact(db.prepare("select * from subscription_artifacts where id = ?").get(input.id));
  }

  function listArtifactsByTenant(tenantId) {
    return db.prepare(`
      select * from subscription_artifacts
      where tenant_id = ?
      order by created_at desc, id asc
    `).all(tenantId).map(mapArtifact);
  }

  function findArtifactBySecretHash(artifactHash) {
    return mapArtifactAuth(db.prepare(`
      select
        a.id,
        a.tenant_id,
        a.artifact_hash,
        a.artifact_prefix,
        a.status,
        a.first_seen_at,
        a.last_seen_at,
        a.rotated_at,
        a.revoked_at,
        a.bound_ip_prefix_hash,
        a.bound_user_agent_hash,
        a.refresh_count,
        a.created_at,
        a.updated_at,
        t.display_name,
        t.status as tenant_status,
        t.expires_at as tenant_expires_at,
        t.note as tenant_note,
        t.node_id as tenant_node_id,
        t.credential_mode as tenant_credential_mode,
        t.token_hash as tenant_token_hash,
        t.token_prefix as tenant_token_prefix,
        t.last_used_at as tenant_last_used_at,
        t.created_at as tenant_created_at,
        t.updated_at as tenant_updated_at
      from subscription_artifacts a
      join subscription_tenants t on t.id = a.tenant_id
      where a.artifact_hash = ?
    `).get(artifactHash));
  }

  function markArtifactRefreshed(id, { now, ipPrefixHash = null, userAgentHash = null }) {
    assertWritable(db); // P0-2 phase fence: BWH writes only while BWH_ACTIVE.
    const result = db.prepare(`
      update subscription_artifacts
      set
        first_seen_at = coalesce(first_seen_at, @now),
        last_seen_at = @now,
        bound_ip_prefix_hash = coalesce(bound_ip_prefix_hash, @ipPrefixHash),
        bound_user_agent_hash = coalesce(bound_user_agent_hash, @userAgentHash),
        refresh_count = refresh_count + 1,
        updated_at = @now
      where id = @id
    `).run({ id, now, ipPrefixHash, userAgentHash });

    if (result.changes !== 1) {
      return null;
    }

    return mapArtifact(db.prepare("select * from subscription_artifacts where id = ?").get(id));
  }

  function revokeArtifact(id, { now }) {
    assertWritable(db); // P0-2 phase fence: BWH writes only while BWH_ACTIVE.
    const result = db.prepare(`
      update subscription_artifacts
      set status = 'revoked', revoked_at = ?, updated_at = ?
      where id = ?
    `).run(now, now, id);
    return result.changes === 1 ? mapArtifact(db.prepare("select * from subscription_artifacts where id = ?").get(id)) : null;
  }

  const rotateArtifactTransaction = db.transaction((id, input) => {
    assertWritable(db); // P0-2 phase fence, first statement in transaction.
    const current = db.prepare("select * from subscription_artifacts where id = ?").get(id);
    if (!current) {
      return null;
    }

    db.prepare(`
      update subscription_artifacts
      set status = 'rotated', rotated_at = ?, updated_at = ?
      where id = ?
    `).run(input.now, input.now, id);

    db.prepare(`
      insert into subscription_artifacts (
        id, tenant_id, artifact_hash, artifact_prefix, status,
        first_seen_at, last_seen_at, rotated_at, revoked_at,
        bound_ip_prefix_hash, bound_user_agent_hash,
        recent_ip_hashes_json, recent_user_agent_hashes_json,
        refresh_count, created_at, updated_at
      ) values (
        @id, @tenantId, @artifactHash, @artifactPrefix, 'active',
        null, null, null, null,
        null, null,
        '[]', '[]',
        0, @now, @now
      )
    `).run({
      id: input.id,
      tenantId: current.tenant_id,
      artifactHash: input.artifactHash,
      artifactPrefix: input.artifactPrefix,
      now: input.now
    });

    return {
      previous: mapArtifact(db.prepare("select * from subscription_artifacts where id = ?").get(id)),
      replacement: mapArtifact(db.prepare("select * from subscription_artifacts where id = ?").get(input.id))
    };
  });

  function rotateArtifact(id, input) {
    return rotateArtifactTransaction(id, input);
  }

  // Portal link reset has a durable plan in the control database. Only this
  // exact plan may be replayed; the legacy Admin rotation API is separate.
  function commitPreparedArtifactRotation(input) {
    const conflict = () => Object.assign(new Error("Subscription link reset conflicts with runtime state"), {
      code: "subscription_link_reset_conflict"
    });
    return db.transaction(() => {
      assertWritable(db); // P0-2 phase fence, first statement in transaction.
      const current = db.prepare("select * from subscription_artifacts where id = ?").get(input.previousArtifactId);
      const tenant = db.prepare("select * from subscription_tenants where id = ?").get(input.tenantId);
      if (!current || current.tenant_id !== input.tenantId || !tenant || tenant.status !== "active"
        || !Number.isFinite(Date.parse(tenant.expires_at)) || Date.parse(tenant.expires_at) <= Date.parse(input.now)
        || input.replacementArtifactId === input.previousArtifactId || current.artifact_hash === input.artifactHash) throw conflict();
      const replacement = db.prepare("select * from subscription_artifacts where id = ?").get(input.replacementArtifactId);
      const live = db.prepare("select id from subscription_artifacts where tenant_id = ? and status in ('active', 'suspicious')").all(input.tenantId);
      if (current.status === "rotated") {
        if (!replacement || replacement.tenant_id !== input.tenantId || replacement.status !== "active"
          || replacement.artifact_hash !== input.artifactHash || replacement.artifact_prefix !== input.artifactPrefix
          || live.length !== 1 || live[0].id !== replacement.id) throw conflict();
        return { previous: mapArtifact(current), replacement: mapArtifact(replacement) };
      }
      if (!["active", "suspicious"].includes(current.status) || replacement
        || live.length !== 1 || live[0].id !== current.id) throw conflict();
      const updated = db.prepare("update subscription_artifacts set status = 'rotated', rotated_at = ?, updated_at = ? where id = ? and status = ?")
        .run(input.now, input.now, current.id, current.status);
      if (updated.changes !== 1) throw conflict();
      const created = createArtifact({ id: input.replacementArtifactId, tenantId: input.tenantId,
        artifactHash: input.artifactHash, artifactPrefix: input.artifactPrefix, status: "active", now: input.now });
      return { previous: mapArtifact(db.prepare("select * from subscription_artifacts where id = ?").get(current.id)), replacement: created };
    }).immediate();
  }

  function close() {
    if (ownsDatabase) {
      db.close();
    }
  }

  return {
    listTenants,
    getTenant,
    findTenantByTokenHash,
    createTenant,
    renewTenant,
    setTenantNode,
    setTenantStatus,
    resetTenantToken,
    markLastUsed,
    createTempLink,
    findTempLinkByTokenHash,
    markTempLinkUsed,
    createArtifact,
    listArtifactsByTenant,
    findArtifactBySecretHash,
    markArtifactRefreshed,
    revokeArtifact,
    rotateArtifact,
    commitPreparedArtifactRotation,
    close
  };
}

export const createSubscriptionRepository = createSqliteSubscriptionStore;
