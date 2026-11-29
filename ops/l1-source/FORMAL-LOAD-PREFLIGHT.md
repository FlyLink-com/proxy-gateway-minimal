# L1 formal loader preflight (offline only)

```yaml
document_metadata:
  doc_type: operational
  lifecycle: active
  authority_scope: l1_formal_load_preflight
  superseded_by: null
  last_verified_at: 2026-11-29
  production_authority: false
```

Risk A source-only work. Expected: one follow-up implementation branch after source recovery. Validation: synthetic evidence and CLI tests. Production or AWS impact: none.

This gate is not a loader and cannot approve or issue a write. Inputs are opened read-only; there is no HTTP client, SQL execution, secret lookup or real batch replay. It reuses the existing native T1/HWM normalizer and requires the independently pinned snapshot seal. The proposed final target name is disallowed for actual use until separately selected and provisioned; the historical L1, E4 and A–C UUIDs are rejected. Name matching, a caller-supplied pinned manifest and an archived witness do not prove provider freshness or authorization.

Run node ops/l1-source/l1-formal-load-preflight.mjs <evidence-dir> <trusted-manifest-sha256>. Bundle: manifest.json, native-freeze.json, snapshot-seal.json, snapshot.sqlite, target.sql, mapping.json, plan.json, target-witness.json. The manifest pins all input bytes and the source round and target identity; its trusted digest must be supplied independently. INPUTS_MATCH_ONLY is deliberately not READY. The matching test fixture uses invented values. The gate checks snapshot bytes against the seal, not the validity of arbitrary SQL or plan contents.

Required before a real execution candidate can be pinned: review the 30-table extraction/transform and plan semantics; bind to the selected new D1 with live identity, schema and baseline evidence; approve non-synthetic transaction receipt/guard schema; connect a strictly scoped D1 adapter and explicit approval/window verification; verify whole-batch atomicity and same-batch authoritative readback against a dedicated non-production database. Confirmed written is never retried; absence requires a separate decision; unknown stops. No C1, route, authority or production deployment change accompanies this branch.
