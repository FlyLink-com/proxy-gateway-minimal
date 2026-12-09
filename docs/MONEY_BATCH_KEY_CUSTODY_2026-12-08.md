# Money Batch Key Custody (2026-12-08, prep only)

```yaml
document_metadata:
  doc_type: operational
  lifecycle: active
  authority_scope: money_batch_key_custody
  superseded_by: null
  last_verified_at: 2026-12-08
  production_authority: false
```

Status: preparation only. Business writes remain closed; no key is
created, rotated or deployed by this document.

## Keys and custody

| Key | Where it lives | Who injects | Rotation |
|---|---|---|---|
| Relay ingress key (`x-flylink-ingress-key`) | Vercel relay env + BWH server env file (mode 600) | Operator at switch | Rotate both sides together; old key rejected immediately after relay redeploy |
| Cloudflare Access service token | Vercel relay env only | Operator | Cloudflare dashboard; relay redeploy |
| Worker read/write token | Worker secret (connector-token reuse per Yi ruling) | Operator | Worker secret update; known tradeoff: read leak = write leak |
| XSD merchant id / callback secret | Worker secret `XSD_MERCHANT_ID` / `XSD_CALLBACK_SECRET` | Operator at switch, from 1Password `gccltd.co` | Provider console + Worker secret; verify with one real callback after switch |
| Receipt HMAC key | Not yet production: synthetic fixture key only in isolated code | Operator at switch | Dual-read window (write new, read old+new) via receiptCodec read list |
| Recharge catalog | Worker env `RECHARGE_OFFER_CATALOG_JSON` (non-secret price book) | Operator at switch | Redeploy Worker with new catalog; absent catalog fails closed 503 |

## Rules

- Secret values never enter chat, files, logs, PR bodies or receipts;
  only names, lengths and presence are reported.
- 1Password service account is read-only for `gccltd.co`; new entries
  are created by Yi interactively.
- Freeze key is intentionally not created (Yi ruling); freeze stays
  manual.
- Any suspected leak: rotate first, then reconcile money writes in
  the exposure window; do not switch batches on a leaked key.
