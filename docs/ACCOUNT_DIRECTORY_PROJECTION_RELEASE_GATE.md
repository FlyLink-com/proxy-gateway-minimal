# Account directory projection: protected publication gate

Status: candidate only. Local node ingress and transport with fixture identities, real isolated Miniflare D1 reads/writes, 25/25 focused checks. Wrangler dry-build succeeded without bindings. No live Cloudflare Access, no production DB writes or traffic.

Use a new dedicated account-only D1 and Worker. Do not bind L1, the main control-plane D1, staging, or any business database. Verify the actual deployed Worker version and its sole D1 binding against the Cloudflare management plane before enabling it; the in-database marker is defense in depth, not proof of the physical UUID. Create the dedicated schema and set the database marker to that verified UUID by a separate operator step. Never run DDL from application startup.

Expose only the protected internal exact path. Disable public previews; apply Access before enable and use distinct publisher and reader service identities (a common Access application audience is allowed). Verify deny-by-default plus distinct method access before sending any real account rows. BWH signing key remains on BWH; Worker receives only public key. No general Cloudflare management credential in BWH. No public account payload or credentials in logs.

Start with one publication and read back via reader identity. Only four fields. Run comparison on a dedicated read-only SQLite connection, use its data_version before/after publication and readback, and evidence only capture time, row count, self-service count and tuple hash. Changed source version, unconfirmed write, stale snapshot or different binding stops acceptance. No automatic retries of a lost PUT response. Do not turn on production serving in this step. Keep BWH the only production business writer.
