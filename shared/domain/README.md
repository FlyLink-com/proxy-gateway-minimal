# shared/domain — shared domain layer (P0-1 dependency inversion)

Pure domain logic shared by the Server (`server/`) and the control-plane
Worker (`workers/control-plane/`). Files here were moved verbatim from
`server/services/**` (git history preserved); behaviour, export names and
constants are unchanged by the move.

## Boundary contract

- Pure functions / constants / factories only.
- No imports from `server/`, `workers/`, `agent/` or `scripts/`.
- No `node:fs`, `node:net`, `node:http`, no `process.env`, no DB drivers,
  no `fetch`.
- `node:crypto` and `Buffer` are allowed in the files that already used
  them (commerce digests, TOTP verifier, subscription tier,
  credential issuer). This is an
  explicit runtime contract: any Worker bundling these files must run
  with the `nodejs_compat` compatibility flag (declared in
  `workers/control-plane/wrangler.control-plane.jsonc`). Production
  Worker configuration lives outside this repository; its
  `nodejs_compat` state must be verified there, not assumed here.
- No barrel/index re-export layer: consumers import concrete files.
- `shared/third-party-country-codes.json` stays as the validation
  cross-check source; the runtime country table is the inline copy in
  `subscription/third-party-node-country.mjs` (Worker bundling cannot
  resolve the JSON import).

## Layout

- `commerce/` — coin commerce/wallet domain, production catalog
- `billing/` — usage billing cycle
- `subscription/` — Clash rendering, node registry/validation,
  third-party subscription render/tier/country, display name, expiry
  notice, distribution routing
- `security/` — portal TOTP verifier, D1 T2 security primitives,
  email masking (display-only masked email identifiers)
- `credential/` — order edge credential issuer (credential refs and
  issuer factory for subscription link / giftcard fulfillment)
