import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import vm from 'node:vm';
import handler from './vercel/api/pilot.js';

const origin = 'https://portal-pilot.flinkvpn.com';
const workerOrigin = 'https://flylink-portal-direct-pilot-iso.gccltd-co2026.workers.dev';
const authOrigin = 'https://flylink-portal-prod-pilot.auth.ap-northeast-1.amazoncognito.com';
const home = '/v1/pilot';
const start = home + '/auth/start';
const callback = home + '/auth/callback';
const resume = home + '/auth/resume';
const unlock = home + '/unlock';
const formatPath = format => home + '/subscription/' + format;
const deploymentExpiry = '2026-11-30T12:43:22.390Z';
const fixedTime = Date.parse('2026-11-30T12:30:00Z');
const gate = Buffer.alloc(32, 1).toString('base64url');
const bridge = Buffer.alloc(32, 2).toString('base64url');
const cookieKey = Buffer.alloc(32, 3).toString('base64url');
const issuer = 'https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_syntheticTest';
const client = 'syntheticclient001';
const subject = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const scope = origin + '/subscription.read';
const sha = (value, encoding = 'hex') => createHash('sha256').update(value).digest(encoding);
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'synthetic-only', alg: 'RS256', use: 'sig' };
const { rewrites } = JSON.parse(await readFile(new URL('./vercel/vercel.json', import.meta.url), 'utf8'));

const originalDateNow = Date.now;
const originalFetch = globalThis.fetch;
const subtleExtension = Object.getOwnPropertyDescriptor(crypto.subtle, 'timingSafeEqual');
let now = fixedTime;
Date.now = () => now;
Object.defineProperty(crypto.subtle, 'timingSafeEqual', {
  configurable: true,
  value: (a, b) => timingSafeEqual(Buffer.from(a), Buffer.from(b)),
});
const { default: worker } = await import('./fixtures/isolated-entry.mjs');

const env = {
  FLYLINK_PILOT_GATE: gate,
  FLYLINK_PILOT_BRIDGE: bridge,
  FLYLINK_PILOT_UNTIL: deploymentExpiry,
};
Object.assign(process.env, env);
after(() => {
  Date.now = originalDateNow;
  globalThis.fetch = originalFetch;
  if (subtleExtension) Object.defineProperty(crypto.subtle, 'timingSafeEqual', subtleExtension);
  else delete crypto.subtle.timingSafeEqual;
});

function syntheticDatabase() {
  const db = new DatabaseSync(':memory:');
  db.exec(
    "CREATE TABLE portal_direct_pilot_oauth_flow (state_hash TEXT PRIMARY KEY, browser_hash TEXT, verifier TEXT, expires_ms INTEGER);" +
    "CREATE TABLE platform_accounts (id TEXT PRIMARY KEY, status TEXT);" +
    "CREATE TABLE platform_entitlements (id TEXT, account_id TEXT, status TEXT, plan TEXT, valid_from TEXT, valid_until TEXT);" +
    "CREATE TABLE platform_issuance_requests (id TEXT, account_id TEXT, entitlement_id TEXT, status TEXT);" +
    "CREATE TABLE platform_issued_subscription_links (id TEXT, request_id TEXT, updated_at TEXT, artifact_ref TEXT, status TEXT);" +
    "CREATE TABLE platform_account_resource_authorities (authority_ref TEXT, account_id TEXT, resource_request_id TEXT, entitlement_id TEXT, issued_link_id TEXT, status TEXT, revoked_at TEXT);" +
    "CREATE TABLE portal_direct_pilot_permit (slot INTEGER PRIMARY KEY, target_uuid TEXT, active INTEGER, generation TEXT, issuer TEXT, subject_hash TEXT, account_id TEXT, entitlement_id TEXT, entitlement_plan TEXT, issuance_id TEXT, authority_ref TEXT, link_id TEXT, link_version TEXT, artifact_ref TEXT, publication_id TEXT, inventory_version TEXT, inventory_sha256 TEXT, expires_at TEXT);" +
    "CREATE TABLE portal_direct_pilot_delivery (receipt_id TEXT PRIMARY KEY, permit_generation TEXT, link_id TEXT, link_version TEXT, publication_id TEXT, inventory_sha256 TEXT, content_sha256 TEXT, format TEXT, issued_at TEXT);" +
    "INSERT INTO platform_accounts VALUES ('test-account','active');" +
    "INSERT INTO platform_entitlements VALUES ('test-entitlement','test-account','active','monthly_basic','2026-11-01','2026-12-31');" +
    "INSERT INTO platform_issuance_requests VALUES ('test-issue','test-account','test-entitlement','issued');" +
    "INSERT INTO platform_issued_subscription_links VALUES ('test-link','test-issue','test-link-version','test-artifact','active');" +
    "INSERT INTO platform_account_resource_authorities VALUES ('test-authority','test-account','test-issue','test-entitlement','test-link','active',NULL);"
  );
  db.prepare("INSERT INTO portal_direct_pilot_permit VALUES(1,?,1,'test-generation',?,?,'test-account','test-entitlement','monthly_basic','test-issue','test-authority','test-link','test-link-version','test-artifact','synthetic-pilot-remote-01','synthetic-object-v1',?,'2026-12-31')").run(
    '6619fbd7-cefb-4c52-a349-ae1e72e79a13', issuer, sha(subject),
    '74187523bf7eeb7257d5f941457a0d1b67481253a388c175cd7d883e18e8ce75',
  );
  return db;
}

function accessToken() {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const iat = Math.floor(now / 1000);
  const parts = [
    encode({ kid: jwk.kid, alg: 'RS256' }),
    encode({ iss: issuer, client_id: client, aud: origin, scope, sub: subject, token_use: 'access', iat, exp: iat + 240 }),
  ];
  parts.push(sign('sha256', Buffer.from(parts.join('.')), privateKey).toString('base64url'));
  return parts.join('.');
}

async function handleVercel(url, { method = 'GET', body, headers = {} } = {}) {
  const rewrite = rewrites.find(entry => entry.source === url.pathname);
  const routedUrl = new URL(rewrite?.destination ?? url.pathname, origin);
  for (const [name, value] of url.searchParams) routedUrl.searchParams.append(name, value);
  const output = { status: 200, headers: new Headers(), body: Buffer.alloc(0) };
  const req = { url: routedUrl.pathname + routedUrl.search, method, body, headers };
  const res = {
    setHeader(name, value) {
      output.headers.delete(name);
      for (const item of Array.isArray(value) ? value : [value]) output.headers.append(name, item);
    },
    status(value) { output.status = value; return res; },
    end(value) { if (value !== undefined) output.body = Buffer.from(value); return res; },
  };
  await handler(req, res);
  return output;
}

function fixture(t) {
  now = fixedTime;
  const db = syntheticDatabase();
  t.after(() => db.close());
  const codes = new Map();
  const counts = { starts: 0, resumes: 0, swaps: 0, keyReads: 0 };
  let refuseExchange = false;
  let callbackResponse;
  const diagnostics = [];
  const workerEnv = {
    PILOT_BRIDGE: bridge,
    PILOT_ENABLED: '1',
    PILOT_ORIGIN: origin,
    PILOT_COOKIE_KEY: cookieKey,
    COGNITO_AUTH_ORIGIN: authOrigin,
    COGNITO_AUTH_POOL: 'ap-northeast-1_syntheticTest',
    COGNITO_ISSUER: issuer,
    COGNITO_CLIENT_ID: client,
    COGNITO_SCOPE: scope,
    PILOT_DB: {
      withSession(mode) {
        assert.equal(mode, 'first-primary');
        return {
          prepare(sql) {
            return {
              bind(...args) {
                return {
                  first: async () => db.prepare(sql).get(...args),
                  run: async () => db.prepare(sql).run(...args),
                };
              },
            };
          },
        };
      },
    },
  };
  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    if (url.origin === workerOrigin) {
      if (url.pathname === start) counts.starts++;
      if (url.pathname === callback) {
        counts.resumes++;
        if (callbackResponse) return callbackResponse;
      }
      return worker.fetch(new Request(url, options), workerEnv);
    }
    if (url.href === issuer + '/.well-known/jwks.json') {
      counts.keyReads++;
      assert.equal(options.redirect, 'manual');
      return Response.json({ keys: [jwk] });
    }
    if (url.href === authOrigin + '/oauth2/token') {
      counts.swaps++;
      assert.equal(options.method, 'POST');
      assert.equal(options.redirect, 'manual');
      assert.equal(options.body.get('client_id'), client);
      assert.equal(options.body.get('grant_type'), 'authorization_code');
      assert.equal(options.body.get('redirect_uri'), origin + callback);
      const code = options.body.get('code');
      const challenge = codes.get(code);
      assert.ok(challenge, 'mock Cognito received a fresh synthetic code');
      codes.delete(code);
      assert.equal(sha(options.body.get('code_verifier'), 'base64url'), challenge);
      return refuseExchange
        ? Response.json({ error: 'invalid_grant' }, { status: 400 })
        : Response.json({ access_token: accessToken() });
    }
    throw new Error('Outbound network unavailable in the synthetic harness');
  };

  function browser(sharedCookies = new Map(), { blockedStorage = false } = {}) {
    const session = new Map();
    const requests = [];
    const send = async (path, options = {}) => {
      const url = new URL(path, origin);
      assert.equal(url.origin, origin);
      const headers = {
        host: url.host,
        cookie: [...sharedCookies].map(([key, value]) => key + '=' + value).join('; '),
        ...options.headers,
      };
      const output = await handleVercel(url, { ...options, headers });
      requests.push({ method: options.method ?? 'GET', path: url.pathname, body: options.body, output });
      for (const cookie of output.headers.getSetCookie()) {
        assert.match(cookie, /; HttpOnly; Secure; SameSite=Lax/);
        const pair = cookie.split(';', 1)[0];
        const [name, ...value] = pair.split('=');
        if (/; Max-Age=0(?:;|$)/.test(cookie)) sharedCookies.delete(name);
        else sharedCookies.set(name, value.join('='));
      }
      return output;
    };
    async function page(path) {
      const output = await send(path);
      const source = output.body.toString('utf8');
      const script = source.match(/<script\b[^>]*>([\s\S]*?)<\/script>/)?.[1];
      assert.equal(output.status, 200, 'browser wrapper page renders');
      assert.ok(script, 'actual Vercel browser script is present');
      const csp = output.headers.get('content-security-policy');
      if (csp.includes('sha256-')) assert.ok(csp.includes('sha256-' + sha(script, 'base64')));
      const nodes = new Map();
      const node = id => {
        if (!nodes.has(id)) nodes.set(id, {
          textContent: '', hidden: id === 'restart', href: '',
          setAttribute(name, value) { this[name] = value; },
          removeAttribute(name) { delete this[name]; },
          addEventListener(name, callback) { this[name] = callback; },
          append() {}, appendChild() {},
        });
        return nodes.get(id);
      };
      let displayed = new URL(path, origin);
      const navigations = [];
      const pending = [];
      vm.runInNewContext(script, {
        URL, URLSearchParams, console: { log: (...parts) => diagnostics.push(parts), warn: (...parts) => diagnostics.push(parts) },
        location: {
          get href() { return displayed.href; },
          get pathname() { return displayed.pathname; },
          get search() { return displayed.search; },
          get hash() { return displayed.hash; },
          get origin() { return displayed.origin; },
          replace(value) { navigations.push(new URL(value, origin)); },
          assign(value) { navigations.push(new URL(value, origin)); },
        },
        history: {
          replaceState(_state, _title, path) { displayed = new URL(path, displayed); },
        },
        sessionStorage: {
          getItem(key) {
            if (blockedStorage) throw new Error('synthetic storage failure');
            return session.get(key) ?? null;
          },
          setItem(key, value) {
            if (blockedStorage) throw new Error('synthetic storage failure');
            session.set(key, String(value));
          },
          removeItem(key) { session.delete(key); },
        },
        document: { getElementById: node, querySelector: node, createElement: node },
        fetch(path, { method, headers = {}, body }) {
          const contentType = new Headers(headers).get('content-type') ?? 'text/plain;charset=UTF-8';
          const operation = send(path, {
            method,
            headers: { origin, 'content-type': contentType },
            body: contentType.startsWith('application/json') ? JSON.parse(body) : body,
          });
          pending.push(operation);
          return operation.then(response => ({
            status: response.status, headers: response.headers,
            json: async () => JSON.parse(response.body.toString()),
          }));
        },
      });
      await Promise.all(pending);
      await new Promise(resolve => setImmediate(resolve));
      return { source, output, displayed, navigations, nodes };
    }
    return { send, page, session, requests, cookies: sharedCookies };
  }

  function cognitoReturn(authorization, patch = {}) {
    assert.equal(authorization.origin, authOrigin);
    assert.equal(authorization.pathname, '/oauth2/authorize');
    assert.equal(authorization.searchParams.get('redirect_uri'), origin + callback);
    assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(authorization.searchParams.get('scope'), scope);
    assert.equal(authorization.searchParams.get('resource'), origin);
    const code = 'synthetic-callback-' + (counts.starts + counts.swaps);
    codes.set(code, authorization.searchParams.get('code_challenge'));
    const params = new URLSearchParams({ code, state: authorization.searchParams.get('state'), ...patch });
    return callback + '?' + params;
  }

  return {
    browser, counts, cognitoReturn, diagnostics,
    failProvider() { refuseExchange = true; },
    overrideCallback(response) { callbackResponse = response; },
    flowCount: () => db.prepare('SELECT count(*) AS count FROM portal_direct_pilot_oauth_flow').get().count,
    receipts: () => db.prepare('SELECT * FROM portal_direct_pilot_delivery ORDER BY rowid').all(),
  };
}

async function openPilot(browser) {
  const response = await browser.page(unlock + '#' + gate);
  assert.equal(response.displayed.hash, '');
  assert.equal(response.navigations[0]?.pathname, start);
}

async function newAuthorization(browser) {
  const response = await browser.page(start);
  assert.equal(response.navigations.length, 1);
  return response.navigations[0];
}

async function finishAuthorization(browser, path) {
  const response = await browser.page(path);
  assert.equal(response.displayed.search, '');
  assert.equal(response.navigations[0]?.pathname, home);
  assert.equal(browser.requests.findLast(request => request.path === resume)?.output.status, 204);
}

function assertReceipt(response, receipt, format) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /application\/yaml/);
  assert.match(response.headers.get('content-disposition'), /attachment/);
  assert.match(response.headers.get('x-flylink-iso-worker'), /pilot-isolated-d1/);
  assert.match(response.body.toString(), /203\.0\.113\.10/);
  assert.equal(response.headers.get('x-delivery-receipt'), receipt.receipt_id);
  assert.equal(sha(response.body), receipt.content_sha256);
  assert.equal(receipt.format, format);
  assert.equal(receipt.permit_generation, 'test-generation');
  assert.equal(receipt.publication_id, 'synthetic-pilot-remote-01');
}

test('clean login and a fresh login in the same browser each use new PKCE and write only explicit delivery receipts', async t => {
  const scope = fixture(t);
  const browser = scope.browser();
  assert.equal((await browser.send(start)).status, 404);
  await openPilot(browser);
  const first = await newAuthorization(browser);
  await finishAuthorization(browser, scope.cognitoReturn(first));
  assert.equal(scope.counts.swaps, 1);
  assert.equal(scope.flowCount(), 0);
  assert.equal(scope.receipts().length, 0);
  const clash = await browser.send(formatPath('clash'));
  assertReceipt(clash, scope.receipts()[0], 'clash');

  const second = await newAuthorization(browser);
  assert.notEqual(first.searchParams.get('state'), second.searchParams.get('state'));
  assert.notEqual(first.searchParams.get('code_challenge'), second.searchParams.get('code_challenge'));
  await finishAuthorization(browser, scope.cognitoReturn(second));
  assert.equal(scope.counts.swaps, 2);
  assert.equal(scope.flowCount(), 0);
  assert.equal(scope.receipts().length, 1);
  const provider = await browser.send(formatPath('provider'));
  const receipts = scope.receipts();
  assert.equal(receipts.length, 2);
  assertReceipt(provider, receipts[1], 'provider');
  assert.notEqual(receipts[0].receipt_id, receipts[1].receipt_id);
});

test('refreshing or revisiting a consumed callback does not exchange or deliver again, and a new flow can recover', async t => {
  const scope = fixture(t);
  const browser = scope.browser();
  await openPilot(browser);
  const consumed = scope.cognitoReturn(await newAuthorization(browser));
  await finishAuthorization(browser, consumed);
  assertReceipt(await browser.send(formatPath('clash')), scope.receipts()[0], 'clash');

  const refresh = await browser.page(callback);
  const stale = await browser.page(consumed);
  assert.equal(refresh.displayed.search, '');
  assert.equal(stale.displayed.search, '');
  assert.equal(scope.counts.resumes, 1);
  assert.equal(scope.counts.swaps, 1);
  assert.equal(scope.receipts().length, 1);
  assert.match(refresh.source, /href="\/v1\/pilot\/auth\/start"/);
  assert.equal(refresh.nodes.get('restart')?.hidden, false);
  assert.match(refresh.nodes.get('msg')?.textContent ?? '', /CALLBACK_PARAMS_INVALID/);
  assert.equal(stale.nodes.get('restart')?.hidden, false);
  assert.match(stale.nodes.get('msg')?.textContent ?? '', /LOGIN_SESSION_MISSING/);

  await finishAuthorization(browser, scope.cognitoReturn(await newAuthorization(browser)));
  assert.equal(scope.counts.swaps, 2);
  assert.equal(scope.receipts().length, 1);
});

test('fresh same-browser flow ignores a stale callback without spending the newer authorization', async t => {
  const scope = fixture(t);
  const browser = scope.browser();
  await openPilot(browser);
  const old = scope.cognitoReturn(await newAuthorization(browser));
  await finishAuthorization(browser, old);

  const fresh = scope.cognitoReturn(await newAuthorization(browser));
  const stale = await browser.page(old);
  assert.equal(stale.displayed.search, '');
  assert.equal(stale.navigations.some(url => url.pathname === home), false);
  assert.equal(stale.nodes.get('restart')?.hidden, false);
  assert.match(stale.nodes.get('msg')?.textContent ?? '', /CALLBACK_STATE_MISMATCH/);
  assert.equal(scope.counts.swaps, 1);
  assert.equal(scope.receipts().length, 0);
  await finishAuthorization(browser, fresh);
  assert.equal(scope.counts.swaps, 2);
});

test('a different tab and malformed duplicate state or code cannot trigger code exchange', async t => {
  const scope = fixture(t);
  const browser = scope.browser();
  await openPilot(browser);
  const fresh = scope.cognitoReturn(await newAuthorization(browser));
  const otherTab = scope.browser(browser.cookies);
  await otherTab.page(fresh);
  assert.equal(scope.counts.swaps, 0);
  assert.equal(scope.counts.resumes, 0);

  await browser.page(fresh + '&state=' + 'a'.repeat(43));
  await browser.page(fresh + '&code=duplicate');
  assert.equal(scope.counts.swaps, 0);
  assert.equal(scope.counts.resumes, 0);
  assert.equal(scope.receipts().length, 0);
});

test('a direct second server resume rejects the same valid capability without repeating Cognito or delivery', async t => {
  const scope = fixture(t);
  const browser = scope.browser();
  await openPilot(browser);
  const returned = scope.cognitoReturn(await newAuthorization(browser));
  await finishAuthorization(browser, returned);
  const completed = browser.requests.findLast(request => request.path === resume);
  const replay = await browser.send(resume, {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: completed.body,
  });
  assert.ok(replay.status >= 400);
  assert.equal(replay.headers.get('x-flylink-pilot-result'), 'CALLBACK_ALREADY_USED_OR_EXPIRED');
  assert.equal(replay.headers.getSetCookie().length, 0);
  assert.equal(scope.counts.resumes, 2);
  assert.equal(scope.counts.swaps, 1);
  assert.equal(scope.flowCount(), 0);
  assert.equal(scope.receipts().length, 0);
});

test('a Cognito exchange rejection exposes a fixed classification and does not retry or issue', async t => {
  const scope = fixture(t);
  const browser = scope.browser();
  await openPilot(browser);
  const returned = scope.cognitoReturn(await newAuthorization(browser));
  scope.failProvider();
  const failed = await browser.page(returned);
  const response = browser.requests.findLast(request => request.path === resume)?.output;
  assert.ok(response.status >= 400);
  assert.equal(response.headers.get('x-flylink-pilot-result'), 'COGNITO_EXCHANGE_REJECTED');
  assert.equal(response.headers.getSetCookie().length, 0);
  assert.equal(failed.nodes.get('restart')?.hidden, false);
  const displayed = failed.nodes.get('msg')?.textContent ?? '';
  assert.match(displayed, /COGNITO_EXCHANGE_REJECTED/);
  assert.doesNotMatch(displayed + response.body.toString(), /invalid_grant|synthetic-callback/);
  assert.equal(scope.counts.swaps, 1);
  assert.equal(scope.flowCount(), 0);
  assert.equal(scope.receipts().length, 0);
  assert.equal(scope.diagnostics.length, 0);
  await browser.page(returned);
  assert.equal(scope.counts.swaps, 1);
});

test('blocked tab storage and a Cognito error are distinct and reveal no callback values', async t => {
  const scope = fixture(t);
  const blocked = scope.browser(new Map(), { blockedStorage: true });
  await openPilot(blocked);
  const startFailure = await blocked.page(start);
  assert.equal(startFailure.navigations.length, 0);
  assert.equal(startFailure.nodes.get('restart').hidden, false);
  assert.match(startFailure.nodes.get('msg').textContent, /BROWSER_STORAGE_UNAVAILABLE/);

  const browser = scope.browser(blocked.cookies);
  const authorization = await newAuthorization(browser);
  const valid = scope.cognitoReturn(authorization);
  const storageFailure = await blocked.page(valid);
  assert.match(storageFailure.nodes.get('msg').textContent, /BROWSER_STORAGE_UNAVAILABLE/);
  const rejected = await browser.page(callback + '?error=access_denied&error_description=synthetic-provider-detail');
  assert.match(rejected.nodes.get('msg').textContent, /COGNITO_RETURN_ERROR/);
  assert.doesNotMatch(rejected.nodes.get('msg').textContent, /synthetic-provider-detail|access_denied/);
  assert.equal(rejected.displayed.search, '');
  assert.equal(scope.counts.resumes, 0);
  await finishAuthorization(browser, valid);
});

test('an upstream 204 cannot masquerade as a successful browser resume', async t => {
  const scope = fixture(t);
  const browser = scope.browser();
  await openPilot(browser);
  const returned = scope.cognitoReturn(await newAuthorization(browser));
  scope.overrideCallback(new Response(null, { status: 204 }));
  const failed = await browser.page(returned);
  const response = browser.requests.findLast(request => request.path === resume).output;
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('x-flylink-pilot-result'), 'PILOT_UNAVAILABLE');
  assert.equal(response.headers.getSetCookie().length, 0);
  assert.equal(failed.nodes.get('restart').hidden, false);
  assert.equal(failed.navigations.length, 0);
  assert.equal(scope.receipts().length, 0);
});
