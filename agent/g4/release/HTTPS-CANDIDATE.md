# C1 HTTPS integration candidate

This is the exact source candidate for the isolated TLS integration, not a production installer. No credentials or runtime configuration are included. Do not use the old G4 sample service to run this candidate.

Verified: real loopback TLS with ephemeral trusted certificate and exact hostname; untrusted certificate and wrong certificate hostname rejected before the HTTP app; redirect rejected. The real readback issuer observes signed source activation and matching committed target activation. Agent claim returned 200 and receipt returned 201; target ledger had exactly one applied receipt. Agent used a test runtime callback; real Hysteria2 restart was validated separately with the previous Linux loopback harness. Agent state in the TLS integration used a fixture; no process-crash recovery is claimed here.

Production still needs a verified Worker origin, a trusted issuer deployment and identity-checked D1 binding, the actual BWH node/channel profile and protected runner wiring, and an explicit cutover decision. Keep the production writer unchanged. Do not expose the issuer to an unrestricted public origin without deployment-side caller controls and limits.
