import "dotenv/config";
import {
  startProductionProxyGateway
} from "./services/platform/coin-commerce-production-runtime.mjs";
import { installProcessHandlers } from "./start.mjs";

let handle = await startProductionProxyGateway();
if (process.platform === "linux" && process.env.FLYLINK_L1_BWH_SOURCE === "1") {
  const { attachBwhSourceAtStartup } = await import("../ops/l1-source/l1-bwh-systemd-binding.mjs");
  handle = attachBwhSourceAtStartup(handle, { enabled: true });
}
installProcessHandlers(handle);
