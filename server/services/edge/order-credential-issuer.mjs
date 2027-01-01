// Legacy entry point (cleanup batch 8, group B1 extraction).
//
// The implementation moved verbatim to
// `shared/domain/credential/order-credential-issuer.mjs`; the
// control-plane Worker imports it from there directly. This shim only
// forwards for the remaining server-side importers, the JP node
// backfill ops script and tests, and can be deleted once they import
// the shared module (or are retired). Do not add logic here.
export {
  createOrderEdgeCredentialIssuer,
  edgeCredentialRefForOrderChannel,
} from "../../../shared/domain/credential/order-credential-issuer.mjs";
