import { createHash, createPublicKey, verify } from "node:crypto";
import { createAccountDirectoryShadow } from "./account-directory-shadow.mjs";

const SCHEMA = "flylink/account-shadow-page/v1";
const HEX = /^[0-9a-f]{64}$/;
const REF = /^[A-Za-z0-9._:-]{1,128}$/;
const STATUS = new Set(["active", "suspended", "disabled"]);
const MAX_BODY = 64 * 1024;

function hash(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function queryKey(query) {
  return hash([query.status ?? null, query.cursor ?? null, Number(query.limit ?? 20)]);
}

function isIso(value) {
  if (typeof value !== "string") return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

function pageHash(items, nextCursor) {
  if (!Array.isArray(items) || items.length > 100 ||
      (nextCursor !== null && (typeof nextCursor !== "string" || !/^[A-Za-z0-9_-]{1,512}$/.test(nextCursor))) ||
      !items.every((r) => Array.isArray(r) && r.length === 3 &&
        typeof r[0] === "string" && REF.test(r[0]) && STATUS.has(r[1]) && isIso(r[2]))) {
    throw new Error("invalid account shadow page");
  }
  return hash([items, nextCursor]);
}

// The operator signs only independently reconciled pages from a named batch.
// Compare both page reads to the signed digest; never accept an echoed
// checkpoint header or infer freshness from Worker response timestamps.
export function accountShadowReceiptBytes(r) {
  return Buffer.from(JSON.stringify([SCHEMA, r.source, r.target, r.checkpoint,
    r.sourceAsOfMs, r.expiresAtMs, r.queryHash, r.pageHash]));
}

export function accountShadowPageProof(query, page) {
  if (!Array.isArray(page?.items) || page.items.length > 100) {
    throw new Error("invalid account shadow page");
  }
  return { queryHash: queryKey(query),
    pageHash: pageHash(page.items.map((r) => [r.id, r.status, r.createdAt]), page.nextCursor) };
}

export async function boundedJson(response) {
  if (!response.ok || response.redirected || !response.body ||
      !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) {
    await response.body?.cancel().catch(() => {});
    throw new Error("account shadow read unavailable");
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY) throw new Error("account shadow body too large");
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, total)));
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export function createProtectedAccountDirectoryShadow({
  workerOrigin, readToken, access, publicKey, loadReceipt, source, target,
  observe, now = Date.now, fetchImpl = globalThis.fetch, maxAgeMs = 60_000, timeoutMs = 500,
}) {
  const origin = new URL(workerOrigin);
  const validSecret = (value) => typeof value === "string" && /^[\x21-\x7e]{16,512}$/.test(value);
  const bearer = access === undefined && validSecret(readToken);
  const scopedAccess = readToken === undefined && typeof access?.clientId === "string" &&
    /^[a-f0-9]+\.access$/.test(access.clientId) && validSecret(access.clientSecret);
  const requestHeaders = bearer ? { authorization: "Bearer " + readToken } : scopedAccess ? {
    "CF-Access-Client-Id": access.clientId,
    "CF-Access-Client-Secret": access.clientSecret,
    "User-Agent": "Flylink-BWH-Account-Shadow/1.0",
  } : null;
  if (origin.protocol !== "https:" || origin.username || origin.password ||
      origin.pathname !== "/" || origin.search || origin.hash ||
      !requestHeaders ||
      typeof loadReceipt !== "function" || typeof fetchImpl !== "function") {
    throw new TypeError("invalid protected account shadow configuration");
  }
  const key = publicKey?.type === "public" ? publicKey : createPublicKey(publicKey);
  if (key.asymmetricKeyType !== "ed25519") throw new TypeError("Ed25519 public key required");
  return createAccountDirectoryShadow({
    source, target, observe, now, maxAgeMs, timeoutMs,
    async readEvidence({ signal, query, primary }) {
      const queryHash = queryKey(query);
      const raw = await loadReceipt(queryHash, { signal });
      if (!raw) return null;
      const r = { ...raw };
      const time = now();
      if (r.source !== source || r.target !== target ||
          !HEX.test(r.checkpoint ?? "") || r.queryHash !== queryHash || !HEX.test(r.pageHash ?? "") ||
          !Number.isSafeInteger(r.sourceAsOfMs) || !Number.isSafeInteger(r.expiresAtMs) ||
          r.sourceAsOfMs > time || r.expiresAtMs <= time ||
          r.expiresAtMs - r.sourceAsOfMs > maxAgeMs ||
          typeof r.signature !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(r.signature) ||
          !verify(null, accountShadowReceiptBytes(r), key, Buffer.from(r.signature, "base64url")) ||
          pageHash(primary.items, primary.nextCursor) !== r.pageHash) return null;
      return Object.freeze({ source, target, sourceCheckpoint: r.checkpoint, targetCheckpoint: r.checkpoint,
        sourceAsOfMs: r.sourceAsOfMs, expiresAtMs: r.expiresAtMs, pageHash: r.pageHash });
    },
    async readPage(args, { signal, receipt }) {
      const url = new URL("/v1/accounts", origin);
      url.search = new URLSearchParams(args).toString();
      const response = await fetchImpl(url, {
        method: "GET", redirect: "error", cache: "no-store", signal,
        headers: { ...requestHeaders, accept: "application/json" },
      });
      const page = await boundedJson(response);
      if (now() >= receipt.expiresAtMs || accountShadowPageProof(args, page).pageHash !== receipt.pageHash) {
        return { checkpoint: null };
      }
      return { checkpoint: receipt.targetCheckpoint, page };
    },
  });
}
