import { createHash, sign } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { statSync } from "node:fs";
import { accountShadowPageProof, accountShadowReceiptBytes, boundedJson } from "./account-directory-shadow-protected.mjs";

const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const statuses = new Set(["active", "suspended", "disabled"]);
const encode = (r) => Buffer.from(JSON.stringify({createdAt: r.createdAt,id: r.id})).toString("base64url");
const iso = (v) => {
  if (typeof v !== "string") return false;
  const d = new Date(v);
  return Number.isFinite(d.getTime()) && d.toISOString() === v;
};
const project = (row) => {
  if (!row || typeof row.id !== "string" || !ID.test(row.id) || !statuses.has(row.status) || !iso(row.createdAt)) {
    throw new Error("invalid_projection");
  }
  return {id:row.id,status:row.status,createdAt:row.createdAt};
};
const fp = (s) => s.dev+":"+s.ino;

export async function issueAccountShadowReceipts({
  databasePath, source, target, workerVersion, privateKey, readTarget,
  now = Date.now, ttlMs = 60_000,
}) {
  if (privateKey?.asymmetricKeyType !== "ed25519" || privateKey.type !== "private" ||
      !Number.isSafeInteger(ttlMs) || ttlMs < 1000 || ttlMs > 60_000) throw new Error("issuer_config_invalid");
  const initialFile = fp(statSync(databasePath, { bigint: true }));
  const db = new DatabaseSync(databasePath, { readOnly: true, timeout: 750 });
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=750");
    if (fp(statSync(databasePath, { bigint: true })) !== initialFile) throw new Error("source_file_changed");
    const start = now();
    const dataVersion = () => db.prepare("PRAGMA data_version").get().data_version;
    const first = dataVersion();
    db.exec("BEGIN");
    let local;
    try {
      const writer = db.prepare("SELECT authority,phase FROM platform_writer_authority").all();
      if (writer.length !== 1 || writer[0].authority !== "BWH" || writer[0].phase !== "BWH_ACTIVE") {
        throw new Error("source_authority_invalid");
      }
      local = db.prepare("SELECT id,status,created_at AS createdAt FROM platform_accounts ORDER BY created_at DESC,id DESC LIMIT 101").all().map(project);
    } finally { db.exec("ROLLBACK"); }
    if (!local.length || local.length > 100) throw new Error("source_outside_trial_bound");
    const {page, ray} = await readTarget();
    const last = dataVersion();
    const end = now();
    if (last !== first || fp(statSync(databasePath, { bigint: true })) !== initialFile ||
        !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start || end-start>8_000 ||
        end >= start+ttlMs) throw new Error("unstable_source");
    if (!Array.isArray(page?.items) || page.items.length !== local.length ||
        page.nextCursor !== null || !/^[0-9a-f]{16,32}-[A-Z]{3}$/.test(ray ?? "")) {
      throw new Error("incomplete_target");
    }
    const observed = page.items.map(r => {
      if (Object.keys(r ?? {}).sort().join(",") !== "createdAt,id,status") throw new Error("target_projection_scope");
      return project(r);
    });
    if (JSON.stringify(observed)!==JSON.stringify(local)) throw new Error("projection_drift");
    const full = accountShadowPageProof({limit:100},{items:local,nextCursor:null});
    const checkpoint = createHash("sha256").update(JSON.stringify([source,target,workerVersion,start,end,ray,full.pageHash])).digest("hex");
    const receipts = {};
    for (const status of [null, ...statuses]) {
      const filtered = status ? local.filter(r => r.status===status) : local;
      for (const limit of [20,100]) {
        const items=filtered.slice(0,limit);
        const proof=accountShadowPageProof({status,limit},{items,nextCursor:filtered.length>limit?encode(items.at(-1)):null});
        const r={source,target,checkpoint,sourceAsOfMs:start,expiresAtMs:start+ttlMs,...proof};
        r.signature=sign(null,accountShadowReceiptBytes(r),privateKey).toString("base64url");
        receipts[r.queryHash]=r;
      }
    }
    return { receipts, count:local.length, windowMs:end-start, validUntilMs:start+ttlMs };
  } finally { db.close(); }
}

export async function fetchAccountShadowFullPage(access, fetchImpl = fetch) {
  const response=await fetchImpl("https://flylink-bwh-account-shadow.gccltd-co2026.workers.dev/v1/accounts?limit=100",{
    method:"GET",redirect:"error",cache:"no-store",signal:AbortSignal.timeout(4000),
    headers:{
      "CF-Access-Client-Id":access.clientId,"CF-Access-Client-Secret":access.clientSecret,
      "User-Agent":"Flylink-BWH-Account-Shadow/1.0",Accept:"application/json",
    },
  });
  return {page:await boundedJson(response),ray:response.headers.get("cf-ray")};
}
