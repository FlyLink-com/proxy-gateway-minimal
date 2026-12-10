# Source authority registration (W-001, scheme A, 2026-12-10)

```yaml
document_metadata:
  doc_type: operational
  lifecycle: active
  authority_scope: source_authority_registration
  superseded_by: null
  last_verified_at: 2026-12-10
  production_authority: false
```

One brand, one account set, one subscription-entitlement set, one
order/wallet ledger. `flinkvpn.com` acquires; Portal transacts.

| Formal app | Sole source authority | Frozen / other source |
|---|---|---|
| Marketing site `flinkvpn.com` | `gccltd/gccwebos-site` | this repo's `admin/dist-site` build line frozen for site features |
| Web Portal | `gccltd/flylink-web-portal` | this repo's `admin/portal-web` + `admin/portal` frozen; porting source only (Admin app itself stays here) |
| Mobile Portal | `gccltd/gccwebos-mobile` | — |
| Android | `FlyLink-com/gccwebos-android` | `feilian-vpn-releases` role UNKNOWN, registered only |
| Core control plane / Admin / BFF / Worker / D1 | this repo (`FlyLink-com/proxy-gateway-minimal`) | old BWH Server retirement follows the payment-callback line; not closed here |
| Relay | UNKNOWN host — register host, forwarding target and config authority before any production switch | do not create a new relay or change forwarding before registration |

Frozen sources accept security fixes only; new features land in the
authority repo, and a still-needed frozen-source fix must be ported to
the authority repo with a deadline. The Portal BFF contract registry
authority is `contracts/portal-contract-registry.json` in this repo.

This registration does not switch any production entry: the Vercel
domain–project–Git triple must be verified live first. No DNS, ad, or
payment-callback change is authorized by this document.
