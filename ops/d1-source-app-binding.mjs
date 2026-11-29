import { realpathSync, statSync } from "node:fs";
import { listenD1SourceOpsLocal } from "../server/services/platform/d1-source-ops-local.mjs";
import { createD1FreezeHostHandoff } from "../server/services/platform/d1-freeze-host-handoff.mjs";
import { createD1FreezeExecutor } from "../server/services/platform/d1-freeze-executor.mjs";
import { createFreezeDrainCoordinator } from "../server/services/platform/d1-card9-freeze-drain-coordinator.mjs";
import { readWriterAuthority } from "../server/services/platform/single-writer-authority.mjs";
import { observeBoundRound } from "./l1-source/l1-bwh-t5-bound-adapter.mjs";
import * as coordinatorApi from "../server/services/platform/d1-card9-freeze-drain-coordinator.mjs";

export async function installBwhSourceCli({ state, dbPath, expectedIdentity, runDir, round, principal, inspectRecovery, verifyLiveBinding } = {}) {
  // Explicit startup integration only. No entrypoint or env switch auto-arms this.
  if (process.platform !== "linux" || typeof verifyLiveBinding !== "function" || typeof inspectRecovery !== "function" ||
      !expectedIdentity || !round || !principal) throw Error("source_cli_release_binding_missing");
  const wiring = state?.platform?.d1FreezeWiring;
  if (!wiring?.db || realpathSync(dbPath) !== dbPath || realpathSync(wiring.dbPath) !== dbPath ||
      realpathSync(wiring.db.name) !== dbPath) throw Error("source_cli_database_mismatch");
  function verify() {
    const st = statSync(dbPath, {bigint: true});
    if (st.dev !== expectedIdentity.dev || st.ino !== expectedIdentity.ino ||
        verifyLiveBinding() !== true) throw Error("source_cli_binding_changed");
  }
  verify();
  const api = { Database: wiring.db.constructor, readWriterAuthority, ...coordinatorApi };
  const observe = () => {
    verify();
    return observeBoundRound({dbPath, api, expectedIdentity, snapshotId: round.snapshotId, fromEpoch: round.fromEpoch});
  };
  const driver = createD1FreezeHostHandoff({runDir,
    ticket: {...round, ...principal, snapshotId: round.snapshotId, epoch: round.fromEpoch, restoreBy: round.restoreBy, verifyBy: round.verifyBy},
    inspectRecovery: async ticket => {verify(); return inspectRecovery(ticket);},
    inspectFrozen: observe
  });
  return listenD1SourceOpsLocal({socketPath: "/run/flylink-d1-source/ops.sock", driver, principal,
    readAuthority: () => {verify(); return readWriterAuthority(wiring.db);},
    executeFreeze: ({snapshotId}) => {
      verify();
      const coordinator = createFreezeDrainCoordinator(wiring.db, {snapshotId, scheduler: wiring.scheduler});
      // Use existing real deployment probes and timings, not the isolation fixture overrides.
      const executor = createD1FreezeExecutor({
        db: wiring.db, coordinator, dbPath, deferredSnapshot: wiring.deferredSnapshot ?? null,
        trafficAccounting: wiring.trafficAccounting ?? null, coinCommerceStore: wiring.coinCommerceStore ?? null,
        schedulerEnabled: wiring.schedulerEnabled ?? {}, rotationCreation: wiring.rotationCreation ?? null
      });
      return executor.executeFreeze({snapshotId});
    }
  });
}
