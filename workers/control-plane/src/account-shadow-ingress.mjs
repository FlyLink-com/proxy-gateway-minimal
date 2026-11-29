import { createServiceVerifier } from "./account-shadow-service-verifier.mjs";
import { AccountRepository, ACCOUNT_STATUSES } from "./repositories/account-repository.mjs";
import { InvalidCursorError } from "./cursor.mjs";

const origin = "https://flylink-bwh-account-shadow.gccltd-co2026.workers.dev";
const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

export function createAccountShadowIngress({ authenticate, readDirectory }) {
  return async (request) => {
    const url = new URL(request.url);
    if (url.origin !== origin || url.pathname !== "/v1/accounts" || request.method !== "GET") {
      return new Response(null, { status: 404, headers });
    }
    try {
      if (!(await authenticate(request))) return new Response(null, { status: 403, headers });
    } catch { return new Response(null, { status: 403, headers }); }
    const status = url.searchParams.get("status");
    const cursor = url.searchParams.get("cursor");
    const limit = url.searchParams.get("limit") ?? "20";
    const seen = new Set();
    for (const key of url.searchParams.keys()) {
      if (seen.has(key) || !["status", "cursor", "limit"].includes(key)) {
        return new Response(null, { status: 400, headers });
      }
      seen.add(key);
    }
    if (!/^(?:[1-9][0-9]?|100)$/.test(limit) || (status !== null && !ACCOUNT_STATUSES.has(status))) {
      return new Response(null, { status: 400, headers });
    }
    try {
      const page = await readDirectory({ status, cursor, limit: Number(limit) });
      return Response.json({
        items: page.items.map(({ id, status, createdAt }) => ({ id, status, createdAt })),
        nextCursor: page.nextCursor,
      }, { headers });
    } catch (error) {
      return new Response(null, { status: error instanceof InvalidCursorError ? 400 : 503, headers });
    }
  };
}

export default { async fetch(request, env) {
  let authenticate;
  try {
    authenticate = createServiceVerifier({
      issuer: env.ACCOUNT_ACCESS_ISSUER, audience: env.ACCOUNT_ACCESS_AUD, clientId: env.ACCOUNT_ACCESS_CLIENT_ID,
    });
  } catch { return new Response(null, { status: 503, headers }); }
  return createAccountShadowIngress({
    authenticate,
    readDirectory: (args) => new AccountRepository(env.CONTROL_DB).listDirectory(args),
  })(request);
} };
