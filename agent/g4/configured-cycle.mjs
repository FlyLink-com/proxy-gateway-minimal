import { createPublicKey } from "node:crypto";
import { chmod, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createAgentClient, createFileLock, createFileMaterialStore, createJsonStateStore,
  WRITER_ERROR_CODES } from "./agent-client.mjs";
import { createManifestVerifier } from "./manifest.mjs";

function requiredEnv(name) {
  const value = process.env[name];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${name} is required`);
  }
  return value;
}

// The installed CLI never passes a staged adapter. There is no environment
// opt-in here. The programmatic candidate is limited to synthetic loopback HTTP.
// U-F16: the installed (production) cycle uses server-returned writer
// epoch fencing plus the durable apply-intent guard; only the staged
// loopback candidate uses a coordinator epoch provider.
export async function runConfiguredCycle({ validateBaseUrl, writeAppliedMaterials, stagedAdapter } = {}) {
  const baseUrl = validateBaseUrl(requiredEnv("GCCGW_G4_BASE_URL"));
  const nodeRef = requiredEnv("GCCGW_G4_NODE_REF");
  const staged = stagedAdapter !== undefined;
  let stageOptions = {};
  if (staged) {
    const url = new URL(baseUrl);
    if (typeof stagedAdapter !== "function" || url.protocol !== "http:"
      || !["127.0.0.1", "[::1]"].includes(url.hostname)
      || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
      throw new Error("staged Agent startup requires a numeric loopback HTTP origin");
    }
    const provider = stagedAdapter({ baseUrl: url.origin, nodeRef });
    if (typeof provider !== "function") throw new Error("staged Agent startup requires a verified authority reader");
    stageOptions = { epochProvider: provider, writerEpochForwarding: true };
  } else {
    stageOptions = { serverWriterEpoch: true };
  }
  const channelRefs = requiredEnv("GCCGW_G4_CHANNEL_REFS")
    .split(",")
    .map((ref) => ref.trim())
    .filter(Boolean);
  const keyId = requiredEnv("GCCGW_G4_KEY_ID");
  const token = (await readFile(requiredEnv("GCCGW_G4_TOKEN_FILE"), "utf8")).trim();
  const keysJson = JSON.parse(await readFile(requiredEnv("GCCGW_G4_MANIFEST_KEYS_FILE"), "utf8"));
  const publicKeys = new Map(
    Object.entries(keysJson).map(([id, pem]) => [id, createPublicKey(pem)]),
  );
  const stateDir = requiredEnv("GCCGW_G4_STATE_DIR");
  const materialsDir = requiredEnv("GCCGW_G4_MATERIALS_DIR");
  // Production ingress: the control-plane Worker sits behind
  // Cloudflare Access, so the node reaches it through the relay
  // front door (route prefix "/api" + ingress key header). Direct
  // Worker access keeps the default "/v1/agent" prefix and no key.
  const routePrefix = process.env.GCCGW_G4_ROUTE_PREFIX ?? "/v1/agent";
  if (!/^\/[A-Za-z0-9][A-Za-z0-9/_-]*$/.test(routePrefix) || routePrefix.endsWith("/")) {
    throw new Error("GCCGW_G4_ROUTE_PREFIX is invalid");
  }
  const ingressKey = process.env.GCCGW_G4_INGRESS_KEY_FILE
    ? (await readFile(process.env.GCCGW_G4_INGRESS_KEY_FILE, "utf8")).trim()
    : null;
  if (ingressKey !== null && ingressKey.length === 0) {
    throw new Error("GCCGW_G4_INGRESS_KEY_FILE is empty");
  }
  const ingressHeaders = ingressKey ? { "x-flylink-ingress-key": ingressKey } : {};
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await chmod(stateDir, 0o700);

  const transport = {
    async fetchDesiredState({ headers, idempotencyKey }) {
      const url = new URL(`${baseUrl}${routePrefix}/desired-state`);
      url.searchParams.set("nodeRef", nodeRef);
      url.searchParams.set("channelRefs", channelRefs.join(","));
      const response = await fetch(url, {
        headers: { ...headers, ...ingressHeaders, "idempotency-key": idempotencyKey },
        ...(staged ? { redirect: "error" } : {}),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        const error = new Error("desired-state fetch failed: HTTP " + response.status);
        error.statusCode = response.status;
        if (body?.error?.code) error.code = body.error.code;
        throw error;
      }
      return response.json();
    },
    async submitReceipt(receipt, { headers }) {
      const response = await fetch(`${baseUrl}${routePrefix}/receipts`, {
        method: "POST",
        headers: {
          ...headers,
          ...ingressHeaders,
          "content-type": "application/json",
          "idempotency-key": receipt.idempotencyKey,
        },
        body: JSON.stringify(receipt),
        ...(staged ? { redirect: "error" } : {}),
      });
      if (!response.ok) {
        const error = new Error(`receipt submit failed: HTTP ${response.status}`);
        // Preserve stable writer-authority codes in every mode so a
        // stale-epoch receipt rejection is reported, not swallowed.
        const body = await response.json().catch(() => null);
        if (WRITER_ERROR_CODES.has(body?.error?.code)) error.code = body.error.code;
        error.statusCode = response.status;
        throw error;
      }
    },
  };

  const client = createAgentClient({
    nodeRef,
    channelRefs,
    transport,
    ...stageOptions,
    materialStore: createFileMaterialStore(materialsDir),
    verifier: createManifestVerifier({ publicKeys }),
    stateStore: createJsonStateStore(join(stateDir, "applied-state.json"), { durable: true }),
    lock: createFileLock(join(stateDir, "agent.lock")),
    auth: { keyId, token },
    config: {
      // Durable apply intent in both modes (state store below is
      // durable): production no longer applies without an intent record.
      applyIntentEnabled: true,
      dryRun: process.env.GCCGW_G4_DRY_RUN !== "false",
      applyEnabled: process.env.GCCGW_G4_APPLY_ENABLED === "true",
    },
    apply: async ({ manifest, materials }) => {
      await writeAppliedMaterials(stateDir, manifest.generation, materials);
    },
  });

  return client.runOnce();
}
