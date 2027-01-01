// Legacy entry point (cleanup batch 8, first protected-file extraction).
//
// The implementation moved verbatim to
// `shared/domain/security/email-masking.mjs`; the control-plane Worker
// imports it from there directly. This shim only forwards for the
// remaining server-side importers and tests, and can be deleted once
// they import the shared module (or are retired). Do not add logic here.
export {
  EMAIL_DISPLAY_FALLBACK,
  isMaskedEmailDisplay,
  maskEmail,
  maskEmailOrKeep,
} from "../../../shared/domain/security/email-masking.mjs";
