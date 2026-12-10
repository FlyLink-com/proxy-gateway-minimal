import { test } from 'node:test';
import assert from 'node:assert';
import { createServer } from 'node:http';
import { DEFAULT_CHECKS, runChecks } from './edge-smoke.mjs';

function serve(html, bundle) {
  return new Promise((resolve) => {
    const s = createServer((req, res) => {
      if (req.url.endsWith('.js')) { res.end(bundle); }
      else if (req.url.startsWith('/api/')) { res.statusCode = 404; res.end('not found'); }
      else res.end(html);
    });
    s.listen(0, '127.0.0.1', () => resolve({ s, base: `http://127.0.0.1:${s.address().port}` }));
  });
}
const quiet = () => {};

test('catches rolled-back bundle and missing markers', async () => {
  const { s, base } = await serve('<script src="/assets/index-BdjMLooj.js"></script>', 'old package');
  const failures = await runChecks([{ name: 'mobile', url: `${base}/`, expect: [200],
    bundle: { denylist: ['index-BdjMLooj.js'], markers: ['subscription/requests'] } }], quiet);
  s.close();
  assert.equal(failures, 1);
});

test('catches api interface anomaly (404 instead of 401)', async () => {
  const { s, base } = await serve('ok', '');
  const failures = await runChecks([{ name: 'api', url: `${base}/api/read/v1/me/usage`, expect: [401] }], quiet);
  s.close();
  assert.equal(failures, 1);
});

test('passes healthy target', async () => {
  const { s, base } = await serve('<script src="/assets/index-New123.js"></script>', 'x subscription/requests y');
  const failures = await runChecks([{ name: 'mobile', url: `${base}/`, expect: [200],
    bundle: { denylist: ['index-BdjMLooj.js'], markers: ['subscription/requests'] } }], quiet);
  s.close();
  assert.equal(failures, 0);
});

test('dummy bearer probe forwards authorization header', async () => {
  const s = createServer((req, res) => {
    res.statusCode = req.headers.authorization === 'Bearer edge-smoke-dummy' ? 401 : 404;
    res.end('{}');
  });
  await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${s.address().port}`;
  const failures = await runChecks([{
    name: 'api-dummy-bearer', url: `${base}/api/read/v1/me/plan-switch/state`,
    expect: [401], headers: { authorization: 'Bearer edge-smoke-dummy' },
  }], quiet);
  s.close();
  assert.equal(failures, 0);
});

test('default checks probe both subscription domains with invalid credentials', () => {
  const byName = new Map(DEFAULT_CHECKS.map((c) => [c.name, c]));
  assert.deepEqual(byName.get('sub-invalid-token').expect, [401]);
  assert.match(byName.get('sub-invalid-token').url, /^https:\/\/sub\.gccwebos\.com\//);
  assert.deepEqual(byName.get('sub-invalid-artifact').expect, [404]);
  assert.deepEqual(byName.get('sub-flink-invalid-token').expect, [401]);
  assert.match(byName.get('sub-flink-invalid-token').url, /^https:\/\/sub\.flinkvpn\.com\//);
  assert.deepEqual(byName.get('sub-flink-invalid-artifact').expect, [404]);
  assert.match(byName.get('sub-flink-invalid-artifact').url, /^https:\/\/sub\.flinkvpn\.com\//);
  // Probe tokens must satisfy the relay token charset, or the relay
  // answers 404 before the Worker can answer 401.
  for (const name of ['sub-invalid-token', 'sub-flink-invalid-token']) {
    assert.match(byName.get(name).url, /[?&]token=[A-Za-z0-9_-]+$/);
  }
});
