# BWH source-round CLI

```yaml
document_metadata:
  doc_type: operational
  lifecycle: active
  authority_scope: l1_bwh_source_round_cli
  superseded_by: null
  last_verified_at: 2026-11-29
  production_authority: false
```

Risk A for a real run; this change is source only. No D1 commands, secrets, routes, or cutover are part of it.

From the pinned release, run as the local BWH host operator:
- `node ops/l1-source/bwh-source-round.mjs preflight` checks the staged window, archive-capable exact executor, restart gate, independent T5 readiness and exact private socket. It does not arm the window or submit T1.
- `node ops/l1-source/bwh-source-round.mjs run` uses that same staged, approved window. It is once-only: durable CLI claim, one T1 submission, verify durable T1, confirm restart hold, seal the approved source scope, wait for the independent T5, verify restoration and persist the receipt. Snapshot failure does not cancel independent T5. Only a proven matching T5 and restart hold allow app restoration. It never writes D1.
- `node ops/l1-source/bwh-source-round.mjs status` checks the retained window's durable SQLite and journal evidence without issuing another T1 or T5. Keep the root-owned window file and run journal until the round is concluded; do not reuse them for a different round. Uncertain delivery means read status and do not rerun.

- `node ops/l1-source/bwh-source-round.mjs resume` checks the same root-approved window, original application invocation and exact durable T1/T5. It never claims or submits T1, and does not reset journals. From durable T1 it may complete a not-yet-started seal while independent T5 remains ready. From exact T5 it may verify and reuse an existing seal, then complete application restoration or return the existing receipt. An incomplete snapshot is preserved, not overwritten or accepted. Unknown T1, missing original invocation evidence, a changed target, or expired restore evidence leaves the operation stopped.

The approval package must bind the immutable release, actual epoch, snapshot ID, trusted operator, running units, deadline and rollback handling. The root operator must stage the existing window/guard files, open the application feature flag and start the independent recovery before invoking `run`. Run detached from an interactive SSH lifetime if the operation itself must survive disconnect; the recovery service is independent in either case. If a disconnect occurs before the CLI confirms T1 to the root restart guard, do not remove the hold; recover through the approved same-round procedure.

The currently deployed #924 core separately passed the T1 archive and T5 recovery compatibility test. That does not confer formal seal eligibility: it does not produce the credential HWM checkpoint hashes required by the existing normalizer. The CLI accepts the exercised core digest or another exact digest declared compatible in the trusted root window with its verification receipt digest. A root operator must actually verify and approve that compatibility before pinning it. It never uses a mutable, unchecked executor. Preflight validates tracking and its complete baseline read-only; it does not reapply an already installed schema. Installing this CLI alone does not make the closed-state production deployment executable for a formal snapshot. The seal-capable candidate, owned window activation and restart-condition installation are a separate release; do not spoof legacy receipt data.

## Recovery interruption
- While the verification window is still live, a resume can start one replacement recovery unit only when the original unit has no PID or pending job, the exact T1 is independently durable, and no T5 attempt marker exists. The replacement binds the same policy, database and restart hold; it does not require the original app process to be alive. A preexisting T5 marker without a matching durable T5 stays unknown and is never replayed automatically.
- After the verification deadline, an exact durable T5 permits bounded readback of recovery and any existing seal under the same approved round. The CLI can add a missing receipt after proof, but it cannot submit T1/T5, create a snapshot, restart the app, or change the restart hold. If the app was not already restored or the seal evidence cannot be verified, the CLI reports the incomplete state rather than fabricating a completion.

- After durable T5 and while the restart fence is armed, a stopped application with no PID or queued job may receive one guarded start through the same restart journal. A live replacement or queued job is only observed.
- A failed watchdog takeover can be tried once more only with a durable same-round proof that the local systemctl process never spawned, no T5 attempt, and a fresh check that the watchdog has no PID or pending job. Timeout or a nonzero status from a launched systemctl is not such proof. Keep all markers.
