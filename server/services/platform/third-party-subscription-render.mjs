// Legacy entry point (cleanup batch 8, group A2 extraction).
//
// The implementation moved verbatim to
// `shared/domain/subscription/third-party-subscription-render.mjs`; the
// control-plane Worker imports it from there directly. This shim only
// forwards for the remaining server-side importers and tests, and can
// be deleted once they import the shared module (or are retired).
// Do not add logic here.
export {
  FLINK_AD_SERVERS,
  THIRD_PARTY_NAME_INDEX,
  THIRD_PARTY_NAME_MARKER,
  THIRD_PARTY_NAME_RESERVATIONS,
  THIRD_PARTY_REGION_NAMES,
  applyThirdPartyProxyConfig,
  bilingualThirdPartyName,
  countryFlagEmoji,
  decorateThirdPartyServers,
  nameOwnServers,
  nameOwnServersInList,
  safeThirdPartyDisplayLabel,
  thirdPartyDisplayNameBase,
} from "../../../shared/domain/subscription/third-party-subscription-render.mjs";
