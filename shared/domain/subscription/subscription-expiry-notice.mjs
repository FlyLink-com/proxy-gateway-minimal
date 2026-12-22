// Public, constant-only output. Never accepts a tenant, token, catalog or URL.
export const SUBSCRIPTION_RENEWAL_URL = "https://flinkvpn.com";
export const SUBSCRIPTION_EXPIRY_MESSAGE = "当前订阅已过期，请访问用户面板进行充值";
export const SUBSCRIPTION_QUOTA_EXHAUSTED_MESSAGE = "当前订阅流量已用完";

function generateSubscriptionRejectNotice({ providerOnly = false, message, comment }) {
  const labels = [message, SUBSCRIPTION_RENEWAL_URL];
  const proxies = ["proxies:", ...labels.flatMap(name => [
    `  - name: ${JSON.stringify(name)}`,
    "    type: reject"
  ])];
  if (providerOnly) return [...proxies, ""].join("\n");
  return [
    comment,
    "mode: rule",
    "allow-lan: false",
    ...proxies,
    "proxy-groups:",
    '  - name: "GLOBAL"',
    "    type: select",
    "    proxies:",
    ...labels.map(name => `      - ${JSON.stringify(name)}`),
    "rules:",
    // Permit only the public panel and subscription-refresh host by direct access.
    // No provider is used, so a cached provider cannot supply stale endpoints.
    "  - DOMAIN,portal.gccwebos.com,DIRECT",
    "  - DOMAIN,sub.gccwebos.com,DIRECT",
    "  - MATCH,REJECT",
    ""
  ].join("\n");
}

export function generateSubscriptionExpiryNotice({ providerOnly = false } = {}) {
  return generateSubscriptionRejectNotice({
    providerOnly,
    message: SUBSCRIPTION_EXPIRY_MESSAGE,
    comment: "# Expired subscription: no service endpoints or credentials are included."
  });
}

// Quota exhausted uses the same reject-only shape as expiry: a refresh
// replaces every owned and third-party endpoint with reject entries, so
// third-party nodes (whose traffic never passes the metering path)
// cannot bypass the stop at the distribution layer.
export function generateSubscriptionQuotaExhaustedNotice({ providerOnly = false } = {}) {
  return generateSubscriptionRejectNotice({
    providerOnly,
    message: SUBSCRIPTION_QUOTA_EXHAUSTED_MESSAGE,
    comment: "# Quota exhausted subscription: no service endpoints or credentials are included."
  });
}
