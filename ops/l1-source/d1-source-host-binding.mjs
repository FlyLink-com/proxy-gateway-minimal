import { readFileSync } from "node:fs";
import { join } from "node:path";
import { consumeD1FreezeHostReceipt } from "../../server/services/platform/d1-freeze-host-receipt.mjs";
import { runBwhRecovery } from "./l1-bwh-host-recovery.mjs";
import { sealFrozenSnapshot } from "./l1-bwh-snapshot-seal.mjs";
import { openRun, restartOnce } from "./l1-source-journal.mjs";
import tables from "./v03-source-tables.json" with { type: "json" };

const hex = /^[a-f0-9]{64}$/;
Object.freeze(tables);
if (tables.length !== 30 || new Set(tables).size !== 30 || !tables.every(t => /^platform_[a-z_]+$/.test(t)))
  throw Error("invalid_v03_source_scope");

export async function runBwhSourceHost({round,runDir,dbPath,expectedIdentity,api,verifyInstance,ready,
  observeBefore,observeAfter,requestRestart,health,record,verifyRecoveryBinding} = {}) {
  for (const f of [verifyInstance,ready,observeBefore,observeAfter,requestRestart,health,record])
    if (typeof f !== "function") throw Error("source_host_release_binding_missing");
  if (!Number.isSafeInteger(round?.restoreBy) || !Number.isSafeInteger(round?.verifyBy) ||
      round.verifyBy <= round.restoreBy || round.restoreBy <= Date.now()) throw Error("source_host_round_invalid");
  const exact = (w, phase) => w?.phase === phase && w.identityPinned === true && w.chainValid === true &&
    w.authority === "BWH" && w.snapshotId === round.snapshotId && w.fromEpoch === round.fromEpoch &&
    w.epoch === round.fromEpoch + (phase === "FROZEN" ? 1 : 2) && hex.test(w.freezeDigest ?? "") &&
    (phase === "FROZEN" ? w.transitionId === "T1" : w.transitionId === "T5" && w.exactT1Link === true);
  const before = () => {verifyInstance(); return observeBefore();};
  const recoveryJob = runBwhRecovery({round,runDir,dbPath,expectedIdentity,api,verifyInstance,ready,verifyRecoveryBinding,
    verifySealed: (_round, w) => {
      try {
        const s = JSON.parse(readFileSync(join(runDir, round.snapshotId + ".seal.json"),"utf8"));
        return exact(w,"FROZEN") && s.kind === "l1-snapshot-seal-v1" && s.transitionId === "T1" &&
          s.snapshotId === round.snapshotId && s.epoch === w.epoch && s.freezeDigest === w.freezeDigest &&
          hex.test(s.sqliteSha ?? "") && hex.test(s.nativeFreezeSha ?? "");
      } catch {return false;}
    }});
  const captureJob = consumeD1FreezeHostReceipt({runDir,round,observe:before,
    capture: args => sealFrozenSnapshot({...args,runDir,dbPath,expectedIdentity,api,tables,observe:before})});
  // Attach both rejection handlers immediately; sealing is not a prerequisite for fail-safe T5.
  void captureJob.catch(() => {});
  const r = await recoveryJob;
  if (r.action !== "restored") return {status: r.action, applicationRestored: false, loadAuthorized: false};
  const t5 = await observeAfter();
  if (!exact(t5,"BWH_ACTIVE")) throw Error("source_host_wrong_t5");
  const restart = await restartOnce({journal:openRun(runDir,round.snapshotId),...round,deadline:round.verifyBy,
    requestRestart,health,observe:async () => {
      const w = await observeAfter();
      return exact(w,"BWH_ACTIVE") && w.freezeDigest === t5.freezeDigest ? w : null;
    }});
  const captured = await captureJob;
  const result = {snapshotId:round.snapshotId,epoch:restart.epoch,freezeDigest:t5.freezeDigest,
    applicationRestored:true, sourceSealed:captured.status === "source_sealed" && captured.seal?.freezeDigest === t5.freezeDigest,
    loadAuthorized:false};
  await record(result);
  return result;
}
