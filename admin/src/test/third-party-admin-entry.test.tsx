import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ restore: vi.fn() }));
vi.mock('../app/admin-cognito-auth', () => ({
  AdminCognitoLogin: class {
    start = vi.fn();
    submitNewPassword = vi.fn();
    submitTotp = vi.fn();
    submitTotpSetup = vi.fn();
  },
  clearAdminCognitoSession: vi.fn(),
  installAdminAuthFetchInterceptor: vi.fn(),
  restoreAdminCognitoSession: mocks.restore,
}));

import { App } from '../App';

function requestPath(input: RequestInfo | URL) {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
}
function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}
const session = { kind: 'session', accessToken: 'tok', expiresAtMs: Date.now() + 900000 };

beforeEach(() => {
  vi.stubEnv('VITE_ADMIN_BASELINE_PREVIEW', 'false');
  vi.stubEnv('VITE_ADMIN_FIXTURE_PREVIEW', 'false');
  window.history.replaceState(null, '', '/#/admin/thirdPartyNodes');
});
afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.clearAllMocks();
});

describe('formal third-party Admin route authentication boundary (Cognito)', () => {
  it('does not request third-party node APIs while unauthenticated', async () => {
    mocks.restore.mockResolvedValue(null);
    const fetchMock = vi.fn(async () => json({}));
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    expect(await screen.findByLabelText('邮箱')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '订阅分发' })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('requests safe distribution reads only after Cognito session restore', async () => {
    mocks.restore.mockResolvedValue(session);
    const safePaths = [
      '/api/admin/third-party-subscriptions/distribution',
      '/api/admin/third-party-subscriptions/sources',
    ];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const path = requestPath(input);
      if (safePaths.includes(path)) return json({ error: 'unauthorized' }, 401);
      return json({});
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    await waitFor(() => expect(fetchMock.mock.calls.some(([input]) => requestPath(input).includes('third-party-subscriptions'))).toBe(true), { timeout: 5000 });
    const paths = fetchMock.mock.calls.map(([input]) => requestPath(input)).filter((path) => safePaths.includes(path));
    expect(paths.sort()).toEqual(safePaths);
  });
});
