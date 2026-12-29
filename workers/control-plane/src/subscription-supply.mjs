// Per-link node supply selection (Yi 2026-12-28): an Admin link can
// render all / none / a chosen subset of owned nodes and of
// third-party nodes. No stored row = all + all, which is every
// stock link (never backfilled) and the create-drawer default.
// Owned identity is the channel ref (server name/id in the proxy
// config); third-party identity is platform_third_party_nodes.id,
// carried on rendered servers as `id` with thirdParty=true.
// Filtering happens at render time, so an edit takes effect on the
// next pull; credential material stays minted for every owned
// channel regardless of selection.

export const SUPPLY_ALL = Object.freeze({
  own: Object.freeze({ mode: "all", ids: Object.freeze([]) }),
  thirdParty: Object.freeze({ mode: "all", ids: Object.freeze([]) }),
});

const MODES = new Set(["all", "none", "list"]);
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;

function parseCategory(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !Object.hasOwn(value, "mode")
      || !Object.hasOwn(value, "ids")) return null;
  if (!MODES.has(value.mode) || !Array.isArray(value.ids)
      || value.ids.length > 256
      || value.ids.some((id) => typeof id !== "string" || !ID.test(id))) {
    return null;
  }
  const ids = [...new Set(value.ids)];
  if (value.mode === "list" && ids.length === 0) return null;
  if (value.mode !== "list" && ids.length !== 0) return null;
  return { mode: value.mode, ids };
}

// Shape-only validation; catalog membership is checked by the
// Admin write path, which owns the catalog queries. Returns the
// normalized selection or null. At least one category must admit
// nodes (both 'none' is rejected here and by the table check).
export function parseSupplySelection(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !Object.hasOwn(value, "own")
      || !Object.hasOwn(value, "thirdParty")) return null;
  const own = parseCategory(value.own);
  const thirdParty = parseCategory(value.thirdParty);
  if (!own || !thirdParty) return null;
  if (own.mode === "none" && thirdParty.mode === "none") return null;
  return { own, thirdParty };
}

export function supplyFromRow(row) {
  if (!row?.supply_own_mode) return null;
  const ids = (json) => {
    try {
      const parsed = JSON.parse(json || "[]");
      return Array.isArray(parsed)
        ? parsed.filter((id) => typeof id === "string") : [];
    } catch { return []; }
  };
  return {
    own: { mode: row.supply_own_mode, ids: ids(row.supply_own_ids_json) },
    thirdParty: {
      mode: row.supply_third_party_mode,
      ids: ids(row.supply_third_party_ids_json),
    },
  };
}

// Missing table (code before migration 0037) reads as default
// all+all, same tolerance as the activation lookup. Any other D1
// read error propagates so the render path fails 503 instead of
// silently widening a restricted link to full supply.
export async function supplyForTenant(db, tenantId) {
  try {
    const row = await db.prepare(
      `SELECT own_mode AS supply_own_mode,
              own_ids_json AS supply_own_ids_json,
              third_party_mode AS supply_third_party_mode,
              third_party_ids_json AS supply_third_party_ids_json
         FROM platform_subscription_supply WHERE tenant_id = ?`,
    ).bind(tenantId).first();
    return supplyFromRow(row) ?? SUPPLY_ALL;
  } catch (error) {
    if (/no such table/i.test(String(error?.message ?? error))) {
      return SUPPLY_ALL;
    }
    throw error;
  }
}

function categoryAdmits(category, id) {
  if (category.mode === "all") return true;
  if (category.mode === "none") return false;
  return category.ids.includes(id);
}

// Owned servers are identified by name or id (channel ref);
// third-party servers by node id. A server matching neither
// category identity is dropped only when its category is
// restricted, never under the default all+all.
export function filterServersBySupply(servers, supply) {
  const filtered = !supply || (supply.own.mode === "all"
      && supply.thirdParty.mode === "all")
    ? servers
    : servers.filter((server) => server.infoSlot
      ? supply.thirdParty.mode !== "none"
      : server.thirdParty
      ? categoryAdmits(supply.thirdParty, server.id)
      : categoryAdmits(supply.own, server.name)
        || categoryAdmits(supply.own, server.id));
  // Info slots (ad placeholders) never stand alone: when every
  // selected real node is gone (e.g. a third-party list whose nodes
  // were all disabled), drop the ads too so the render path's
  // empty check fails 403 instead of serving an ads-only 200 that
  // would consume first-pull activation.
  return filtered.some((server) => !server.infoSlot) ? filtered : [];
}
