// The relay's only Vercel function (2026-12-31 slimming: 173
// wrapper files -> 1, under the Hobby 12-function cap). Reached
// via the vercel.json rewrites (/api/:path* and the agent/sub/pay
// front doors -> /api/index?__relay_path=...); the earlier
// api/[...all].mjs catch-all only matched one path segment in
// production and was rolled back. All route
// selection lives in lib/relay-dispatch.mjs; the four handlers and
// their whitelists are unchanged from the multi-function tree.
import { createRelayDispatcher } from "../lib/relay-dispatch.mjs";
import { createRelayAdminHandler } from "../lib/relay-admin-handler.mjs";
import { createRelayMoneyHandler } from "../lib/relay-money-handler.mjs";
import { handleRead } from "../lib/relay-read-core.mjs";
import { makeHandler } from "../handler.mjs";

const money = createRelayMoneyHandler({
  env: {
    ...process.env,
    WORKER_ORIGIN: "https://flylink-control-plane.gccltd-co2026.workers.dev",
  },
});
const admin = createRelayAdminHandler();
const agentHandlers = {
  "desired-state": makeHandler("desired-state"),
  "writer-readback": makeHandler("writer-readback"),
  receipts: makeHandler("receipts"),
};

const dispatch = createRelayDispatcher({
  money,
  admin,
  read: (req) => handleRead(req, process.env),
  agent: (route) => agentHandlers[route],
});

export default { fetch: dispatch };

// The support-assistant respond wrappers carried maxDuration: 60;
// the merged function keeps that ceiling for every route.
export const config = { maxDuration: 60 };
