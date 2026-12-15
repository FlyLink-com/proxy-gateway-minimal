// Edge smoke probes for production frontends + subscription entry.
// Read-only GETs. Fails (exit 1) on: wrong status, missing body marker,
// denylisted (known rolled-back) bundle, or bundle missing required
// API markers (catches old-package redeploys). Config override via
// EDGE_SMOKE_CONFIG=<json file> for tests.
import { readFileSync } from 'node:fs';

export const DEFAULT_CHECKS = [
  { name: 'official-site', url: 'https://gccwebos.com/', expect: [200],
    bodyIncludes: ['飞连VPN'], bundle: { denylist: ['index-jBjwRBEF.js'], markers: [] } },
  { name: 'mobile', url: 'https://mobile.gccwebos.com/', expect: [200],
    bundle: { denylist: ['index-BdjMLooj.js'],
      markers: ['subscription/requests', 'api/write/v1/me/subscription/reset'] } },
  { name: 'web', url: 'https://web.gccwebos.com/', expect: [200],
    bundle: { denylist: ['index-BdjMLooj.js'], markers: ['api/read/v1/me/usage'] } },
  { name: 'portal', url: 'https://portal.gccwebos.com/', expect: [200],
    bundle: { denylist: ['index-BdjMLooj.js'], markers: ['subscription/requests'] } },
  { name: 'mobile-api-usage-unauth', url: 'https://mobile.gccwebos.com/api/read/v1/me/usage', expect: [401] },
  // Batch unauthenticated probe of the whole user API surface (read
  // whitelist + write entries): every route must answer 401, never
  // 404/5xx. Catches a dropped BFF/relay whitelist entry or a dead
  // upstream in bulk instead of one user report at a time. Authenticated
  // shape checks stay in unit tests (no credentials in CI).
  // The read batch runs twice: bare (BFF answers 401 itself) and with a
  // dummy Bearer (passes the BFF shape check, so the relay file route +
  // whitelist + Worker must answer 401). Bare-only probing masked a
  // missing relay route file for plan-switch/state: unauthenticated was
  // 401 from the BFF while logged-in users got relay 404.
  ...[
    'me', 'me/wallet', 'me/entitlements', 'me/wallet/ledger?limit=1',
    'catalog/offers', 'me/commerce/orders?limit=1',
    'me/recharge/orders?limit=1', 'me/referral/profile',
    'me/referral/performance', 'me/ads-consent',
    'me/plan-switches?limit=1', 'me/plan-switch/state',
    'me/deferred/transitions?limit=1', 'me/usage',
    'me/subscription/requests', 'recharge/offers',
  ].flatMap((path) => [
    {
      name: `api-read-unauth-${path.split('?')[0]}`,
      url: `https://mobile.gccwebos.com/api/read/v1/${path}`, expect: [401],
    },
    {
      name: `api-read-dummy-bearer-${path.split('?')[0]}`,
      url: `https://mobile.gccwebos.com/api/read/v1/${path}`,
      // recharge/offers is a public catalog read: dummy bearer gets 200.
      expect: path === 'recharge/offers' ? [200] : [401],
      headers: { authorization: 'Bearer edge-smoke-dummy' },
    },
  ]),
  ...[
    'me/checkout/quote', 'me/checkout/confirm', 'me/checkout/cancel',
    'me/checkout/refund', 'me/recharge/orders', 'me/referral/link',
    'me/registration/provision', 'me/subscription/generate',
    'me/subscription/reveal', 'me/subscription/reset',
  ].map((path) => ({
    name: `api-write-unauth-${path}`,
    url: `https://mobile.gccwebos.com/api/write/v1/${path}`,
    method: 'POST', expect: [401],
  })),
  { name: 'sub-invalid-token', url: 'https://sub.gccwebos.com/sub/clash.yaml?token=invalidprobe123', expect: [401] },
  { name: 'sub-invalid-artifact', url: 'https://sub.gccwebos.com/sub/a/invalidprobe123', expect: [404] },
  { name: 'sub-flink-invalid-token', url: 'https://sub.flinkvpn.com/sub/clash.yaml?token=invalidprobe123', expect: [401] },
  { name: 'sub-flink-invalid-artifact', url: 'https://sub.flinkvpn.com/sub/a/invalidprobe123', expect: [404] },
];

async function get(url, method = 'GET', headers = {}) {
  const res = await fetch(url, { method, redirect: 'follow', signal: AbortSignal.timeout(20000),
    headers: { ...headers, ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) },
    ...(method === 'POST' ? { body: '{}' } : {}) });
  return { status: res.status, text: await res.text() };
}

export async function runChecks(checks, log = console.log) {
  let failures = 0;
  for (const c of checks) {
    const problems = [];
    try {
      const { status, text } = await get(c.url, c.method, c.headers);
      if (!c.expect.includes(status)) problems.push(`status ${status} != ${c.expect.join('/')}`);
      for (const s of c.bodyIncludes ?? []) if (!text.includes(s)) problems.push(`body missing "${s}"`);
      if (c.bundle) {
        const m = text.match(/src="([^"]*(?:index|main)-[A-Za-z0-9_-]+\.js)"/) || text.match(/((?:index|main)-[A-Za-z0-9_-]+\.js)/);
        if (!m) problems.push('no bundle reference in html');
        else {
          const bundleName = m[1].split('/').pop();
          if (c.bundle.denylist.includes(bundleName)) problems.push(`rolled-back bundle ${bundleName}`);
          if (c.bundle.markers.length) {
            const bundleUrl = new URL(m[1], c.url).href;
            const b = await get(bundleUrl);
            if (b.status !== 200) problems.push(`bundle ${bundleName} status ${b.status}`);
            for (const s of c.bundle.markers) if (!b.text.includes(s)) problems.push(`bundle ${bundleName} missing marker "${s}"`);
          }
          log(`  bundle: ${bundleName}`);
        }
      }
    } catch (e) { problems.push(`fetch error: ${e.message}`); }
    if (problems.length) { failures++; log(`FAIL ${c.name} ${c.url}: ${problems.join('; ')}`); }
    else log(`PASS ${c.name} ${c.url}`);
  }
  return failures;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const checks = process.env.EDGE_SMOKE_CONFIG
    ? JSON.parse(readFileSync(process.env.EDGE_SMOKE_CONFIG, 'utf8'))
    : DEFAULT_CHECKS;
  const failures = await runChecks(checks);
  console.log(failures ? `edge-smoke: ${failures} failure(s)` : 'edge-smoke: all pass');
  process.exit(failures ? 1 : 0);
}
