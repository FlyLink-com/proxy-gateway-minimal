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
  { name: 'sub-invalid-token', url: 'https://sub.gccwebos.com/sub/clash.yaml?token=invalidprobe123', expect: [401] },
  { name: 'sub-invalid-artifact', url: 'https://sub.gccwebos.com/sub/a/invalidprobe123', expect: [404] },
];

async function get(url) {
  const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(20000) });
  return { status: res.status, text: await res.text() };
}

export async function runChecks(checks, log = console.log) {
  let failures = 0;
  for (const c of checks) {
    const problems = [];
    try {
      const { status, text } = await get(c.url);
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
