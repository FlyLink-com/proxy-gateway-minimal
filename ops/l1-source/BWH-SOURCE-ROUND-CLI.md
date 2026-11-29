# BWH source-round CLI

Risk A for a real run; this change is source only. No D1 commands, secrets, routes, or cutover are part of it.

From the pinned release, run as the local BWH host operator:
- `node ops/l1-source/bwh-source-round.mjs preflight` checks the staged window, archive-capable exact executor, restart gate, independent T5 readiness and exact private socket. It does not arm the window or submit T1.
- `node ops/l1-source/bwh-source-round.mjs run` uses that same staged, approved window. It is once-only: durable CLI claim, one T1 submission, verify durable T1, confirm restart hold, seal the approved source scope, wait for the independent T5, verify restoration and persist the receipt. Snapshot failure does not cancel independent T5. Only a proven matching T5 and restart hold allow app restoration. It never writes D1.
- `node ops/l1-source/bwh-source-round.mjs status` checks the retained window's durable SQLite and journal evidence without issuing another T1 or T5. Keep the root-owned window file and run journal until the round is concluded; do not reuse them for a different round. Uncertain delivery means read status and do not rerun.

The approval package must bind the immutable release, actual epoch, snapshot ID, trusted operator, running units, deadline and rollback handling. The root operator must stage the existing window/guard files, open the application feature flag and start the independent recovery before invoking `run`. Run detached from an interactive SSH lifetime if the operation itself must survive disconnect; the recovery service is independent in either case. If a disconnect occurs before the CLI confirms T1 to the root restart guard, do not remove the hold; recover through the approved same-round procedure.

The currently deployed #924 core separately passed the T1 archive and T5 recovery compatibility test. That does not confer formal seal eligibility: it does not produce the credential HWM checkpoint hashes required by the existing normalizer. The CLI refuses a core other than the pinned, exercised seal-capable executor before claiming or submitting T1. Installing this CLI alone does not make the closed-state production deployment executable for a formal snapshot. The seal-capable candidate, owned window activation and restart-condition installation are a separate release; do not spoof legacy receipt data.
