import { beforeEach, describe, expect, it, vi } from 'vitest';

const deviceSession = vi.hoisted(() => ({
  token: '',
  user: null as { uid: string } | null,
  ensureCalls: 0,
  reset() {
    deviceSession.token = '';
    deviceSession.user = null;
    deviceSession.ensureCalls = 0;
  },
}));

vi.mock('../services/deviceSession', () => ({
  getStoredSessionToken: () => deviceSession.token,
  getDeviceSessionUser: () => deviceSession.user,
  ensureDeviceSession: async () => {
    deviceSession.ensureCalls += 1;
    if (!deviceSession.token) {
      deviceSession.token = 'bootstrapped-token';
      deviceSession.user = { uid: 'device-user-1' };
    }
    return deviceSession.user!;
  },
  setRoleSessionToken: (token: string) => {
    deviceSession.token = token;
  },
  clearDeviceSession: () => {
    deviceSession.token = '';
    deviceSession.user = null;
  },
}));

import { ApiError, apiFetch, __resetInFlightGetsForTests } from './apiClient';
import { getApiUrl } from './apiUrl';
import { CANONICAL_SESSION_ID_STORAGE_KEY } from '../utils/storageKeys';

function response(body: unknown, status = 200, contentType = 'application/json'): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': contentType, 'X-Correlation-ID': 'server-correlation' },
  });
}

describe('frontend API boundary', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    __resetInFlightGetsForTests();
    deviceSession.reset();
  });

  it('uses the Cloudflare Worker fallback for deployed API endpoints and preserves external URLs', () => {
    vi.stubGlobal('window', { location: { hostname: 'rq-acg.pages.dev' } });
    expect(getApiUrl('/api/health')).toBe('https://rq.tarekhamada875.workers.dev/api/health');
    expect(getApiUrl('https://example.test/data')).toBe('https://example.test/data');
    vi.unstubAllGlobals();
  });

  it('strips client identity fields while preserving business inputs', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response({ success: true }));
    await apiFetch('/api/vehicles/check-in', {
      method: 'POST',
      body: { garageId: 'garage_1', plateNumber: 'ABC 123', uid: 'spoofed', role: 'admin' },
    });
    const request = fetchMock.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(String(request.body))).toEqual({ garageId: 'garage_1', plateNumber: 'ABC 123' });
    expect((request.headers as Record<string, string>)['X-Correlation-ID']).toBeTruthy();
    expect((request.headers as Record<string, string>)['X-Operation-ID']).toMatch(/^ui_/);
  });

  it('raises a structured ApiError for business failures without expiring the session', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response({ success: false, code: 'GARAGE_CHECK_IN_LOCKED', error: 'GARAGE_CHECK_IN_LOCKED' }, 409));
    const expiryListener = vi.fn();
    window.addEventListener('api-session-expired', expiryListener);
    await expect(apiFetch('/api/vehicles/check-in', { method: 'POST', body: { garageId: 'garage_1', plateNumber: 'ABC 123' } })).rejects.toMatchObject({
      name: 'ApiError', code: 'GARAGE_CHECK_IN_LOCKED', status: 409, correlationId: 'server-correlation',
    });
    expect(expiryListener).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledOnce();
    window.removeEventListener('api-session-expired', expiryListener);
  });

  it('rejects non-auth business failures even when the HTTP status is 200', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(response({
      success: false,
      code: 'GARAGE_NOT_FOUND',
      error: 'GARAGE_NOT_FOUND',
      statusCode: 404,
    }));

    await expect(apiFetch('/api/garages/missing')).rejects.toMatchObject({
      name: 'ApiError',
      code: 'GARAGE_NOT_FOUND',
      status: 404,
      correlationId: 'server-correlation',
    });
  });

  it('preserves intentional auth business responses with HTTP 200', async () => {
    const payload = { success: false, valid: false, error: 'SESSION_NOT_FOUND' };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(response(payload));

    await expect(apiFetch('/api/auth/validate-or-refresh-session', {
      method: 'POST',
      body: {},
    })).resolves.toEqual(payload);
  });

  it('raises a structured session error and dispatches one expiry event for unauthorized responses', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(response({ success: false, code: 'SESSION_EXPIRED', error: 'SESSION_EXPIRED' }, 401));
    const expiryListener = vi.fn();
    window.addEventListener('api-session-expired', expiryListener);
    const promise = apiFetch('/api/auth/validate-or-refresh-session');
    await expect(promise).rejects.toMatchObject({ name: 'ApiError', code: 'SESSION_EXPIRED', status: 401 });
    expect(expiryListener).toHaveBeenCalledOnce();
    expect((expiryListener.mock.calls[0][0] as CustomEvent).detail.correlationId).toBe('server-correlation');
    window.removeEventListener('api-session-expired', expiryListener);
  });

  it('fails predictably on network errors and request timeouts', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('offline'));
    await expect(apiFetch('/api/health')).rejects.toMatchObject({ name: 'ApiError', code: 'NETWORK_ERROR' });

    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    }));
    await expect(apiFetch('/api/health', { timeoutMs: 1 })).rejects.toMatchObject({ name: 'ApiError', code: 'API_TIMEOUT' });
  });

  it('converts HTML and malformed JSON responses into typed invalid-response errors', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('<html>failure</html>', { status: 502, headers: { 'content-type': 'text/html' } }));
    await expect(apiFetch('/api/health')).rejects.toMatchObject({ name: 'ApiError', code: 'INVALID_RESPONSE', status: 502 });

    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{not-json', { status: 200, headers: { 'content-type': 'application/json' } }));
    await expect(apiFetch('/api/health')).rejects.toMatchObject({ name: 'ApiError', code: 'INVALID_RESPONSE', status: 200 });
  });

  it('exposes ApiError as an Error for existing UI catch blocks', () => {
    const error = new ApiError('failure', { code: 'TEST', status: 400 });
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('failure');
  });

  it('attaches the stored Worker session token as a Bearer header', async () => {
    deviceSession.token = 'stored-token';
    deviceSession.user = { uid: 'user-1' };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.resolve(response({ success: true })));

    await Promise.all([
      apiFetch('/api/health'),
      apiFetch('/api/health'),
      apiFetch('/api/health'),
    ]);

    for (const call of fetchMock.mock.calls) {
      const headers = (call[1] as RequestInit).headers as Record<string, string>;
      expect(headers.Authorization).toBe('Bearer stored-token');
    }
    // The token is read synchronously from storage — no bootstrap needed.
    expect(deviceSession.ensureCalls).toBe(0);
  });

  it('bootstraps a device session once when no token is stored yet', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.resolve(response({ success: true })));

    await Promise.all([
      apiFetch('/api/health'),
      apiFetch('/api/health'),
    ]);

    // The bootstrap fallback ran and its minted token rides every request.
    expect(deviceSession.ensureCalls).toBeGreaterThan(0);
    for (const call of fetchMock.mock.calls) {
      const headers = (call[1] as RequestInit).headers as Record<string, string>;
      expect(headers.Authorization).toBe('Bearer bootstrapped-token');
    }

    // The device-session endpoint itself is never sent a Bearer header.
    await apiFetch('/api/auth/device-session', { method: 'POST', body: { sessionId: 's1' } });
    const bootstrapCall = fetchMock.mock.calls[fetchMock.mock.calls.length - 1];
    const bootstrapHeaders = (bootstrapCall[1] as RequestInit).headers as Record<string, string>;
    expect(bootstrapHeaders.Authorization).toBeUndefined();
  });

  it('shares one in-flight GET across identical concurrent callers (single-flight, perf audit F2)', async () => {
    // Owner debug audit 2026-11-17: the first admin load fired the same list
    // GETs twice 3-4ms apart — two round trips for one answer. The second and
    // third concurrent caller must now ride the first request.
    deviceSession.token = 'stored-token';
    deviceSession.user = { uid: 'user-1' };
    let fetches = 0;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise((resolve) => {
      fetches += 1;
      setTimeout(() => resolve(response({ success: true, garages: [{ id: 'g1' }], hasMore: false, nextCursor: null })), 20);
    }));

    const [a, b, c] = await Promise.all([
      apiFetch('/api/garages?limit=50'),
      apiFetch('/api/garages?limit=50'),
      apiFetch('/api/garages?limit=50'),
    ]);

    expect(fetches).toBe(1);
    expect(b).toEqual(a);
    expect(c).toEqual(a);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Not a cache: once settled, the next call goes to the network again.
    await apiFetch('/api/garages?limit=50');
    expect(fetches).toBe(2);

    // Different endpoints never share.
    await apiFetch('/api/garages?limit=20');
    expect(fetches).toBe(3);

    // POSTs never share, even to the same URL.
    await Promise.all([
      apiFetch('/api/garages?limit=50', { method: 'POST', body: { id: 'g1' } }),
      apiFetch('/api/garages?limit=50', { method: 'POST', body: { id: 'g1' } }),
    ]);
    expect(fetches).toBe(5);
  });

  it('serves cacheTtlMs GETs instantly and revalidates in the background (SWR, perf audit F7)', async () => {
    // Owner debug audit 2026-11-17: every tab return re-downloaded the same
    // bootstrap reads (~1-1.5s each). Within the TTL the cached value must
    // answer immediately while a background revalidation refreshes the copy.
    deviceSession.token = 'stored-token';
    deviceSession.user = { uid: 'user-1' };
    let current = 1_000_000;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => current);
    let fetches = 0;
    let payload = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise((resolve) => {
      fetches += 1;
      const value = payload;
      setTimeout(() => resolve(response({ success: true, config: { creditRate: value } })), 5);
    }));

    try {
      const first = await apiFetch('/api/system-config', { cacheTtlMs: 60_000 });
      expect(fetches).toBe(1);

      // 6s later: still inside the 60s TTL and past the 5s revalidation gap
      // → instant cached answer + a background refresh kicks off.
      current += 6_000;
      payload = 1;
      const second = await apiFetch('/api/system-config', { cacheTtlMs: 60_000 });
      expect(second).toEqual(first); // served instantly from cache
      expect(fetches).toBe(2); // background revalidation started
      await new Promise((resolve) => setTimeout(resolve, 30)); // let revalidation land
      expect(fetches).toBe(2);

      // The next caller sees the refreshed value with no extra fetch.
      const third = await apiFetch('/api/system-config', { cacheTtlMs: 60_000 });
      expect(third).toEqual({ success: true, config: { creditRate: 1 } });
      expect(fetches).toBe(2);

      // Beyond the TTL → blocking network fetch again.
      current += 61_000;
      payload = 2;
      const fourth = await apiFetch('/api/system-config', { cacheTtlMs: 60_000 });
      expect(fourth).toEqual({ success: true, config: { creditRate: 2 } });
      expect(fetches).toBe(3);
    } finally {
      clock.mockRestore();
    }
  });

  it('drops cached reads after a business mutation but not after auth calls (perf audit F7)', async () => {
    let current = 1_000_000;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => current);
    let fetches = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise((resolve) => {
      fetches += 1;
      setTimeout(() => resolve(response({ success: true })), 5);
    }));

    try {
      await apiFetch('/api/garages?limit=50', { cacheTtlMs: 60_000 });
      expect(fetches).toBe(1);

      // Auth traffic must not invalidate (it fires on every heartbeat).
      // fetches: 1 = GET, 2 = the auth POST itself, 3 = bg revalidation.
      current += 6_000;
      await apiFetch('/api/auth/validate-or-refresh-session', { method: 'POST', body: { uid: 'u1' } });
      current += 1_000;
      await apiFetch('/api/garages?limit=50', { cacheTtlMs: 60_000 });
      expect(fetches).toBe(3); // served from cache; only the auth POST + bg revalidation fetched

      // A business mutation invalidates → next read goes to the network.
      current += 6_000;
      await apiFetch('/api/garages/update', { method: 'POST', body: { id: 'g1', isLocked: true } });
      current += 1_000;
      await apiFetch('/api/garages?limit=50', { cacheTtlMs: 60_000 });
      expect(fetches).toBe(5); // 4 = mutation POST, 5 = uncached GET
    } finally {
      clock.mockRestore();
    }
  });

  it('does not share an in-flight GET across different signed-in users', async () => {
    deviceSession.user = { uid: 'user-1' };
    deviceSession.token = 'token-user-1';
    let fetches = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise((resolve) => {
      fetches += 1;
      setTimeout(() => resolve(response({ success: true })), 20);
    }));

    const first = apiFetch('/api/garages?limit=50');
    deviceSession.user = { uid: 'user-2' };
    deviceSession.token = 'token-user-2';
    const second = apiFetch('/api/garages?limit=50');
    await Promise.all([first, second]);

    // Two different users on the same endpoint must never ride each other's
    // response — role-scoped data could differ.
    expect(fetches).toBe(2);
  });

  it('repairs a malformed stored session id before sending it', async () => {
    localStorage.setItem(CANONICAL_SESSION_ID_STORAGE_KEY, 'bad session id!');
    deviceSession.token = 'stored-token';
    deviceSession.user = { uid: 'user-1' };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response({ success: true }));

    await apiFetch('/api/health');

    const headers = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(headers['X-Session-ID']).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
    expect(headers['X-Session-ID']).not.toBe('bad session id!');
  });

  it('does not share an in-flight GET when the same user rotates tokens', async () => {
    deviceSession.user = { uid: 'same-user' };
    deviceSession.token = 'token-a';
    let fetches = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise((resolve) => {
      fetches += 1;
      setTimeout(() => resolve(response({ success: true })), 20);
    }));

    const first = apiFetch('/api/garages?limit=50');
    deviceSession.token = 'token-b';
    const second = apiFetch('/api/garages?limit=50');
    await Promise.all([first, second]);

    expect(fetches).toBe(2);
  });

  it('does not serve SWR data across token rotation for the same user', async () => {
    deviceSession.user = { uid: 'same-user' };
    deviceSession.token = 'token-a';
    let fetches = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      fetches += 1;
      return Promise.resolve(response({ success: true, fetch: fetches }));
    });

    const first = await apiFetch('/api/garages?limit=50', { cacheTtlMs: 60_000 });
    deviceSession.token = 'token-b';
    const second = await apiFetch('/api/garages?limit=50', { cacheTtlMs: 60_000 });

    expect(fetches).toBe(2);
    expect(second).not.toEqual(first);
  });

  it('does not cache a bootstrap response under the anonymous credential', async () => {
    let fetches = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      fetches += 1;
      return Promise.resolve(response({ success: true, fetch: fetches }));
    });

    await apiFetch('/api/garages?limit=50', { cacheTtlMs: 60_000 });
    deviceSession.token = '';
    deviceSession.user = null;
    await apiFetch('/api/garages?limit=50', { cacheTtlMs: 60_000 });

    expect(fetches).toBe(2);
  });

  it('picks up a rotated token for the next request after a role upgrade', async () => {
    deviceSession.token = 'token-user-1';
    deviceSession.user = { uid: 'user-1' };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.resolve(response({ success: true })));

    await apiFetch('/api/health');

    // PIN login swaps the token in place (same uid); the very next request
    // must carry the upgraded credential.
    deviceSession.token = 'token-role-upgraded';
    await apiFetch('/api/health');

    const authHeaders = fetchMock.mock.calls.map(
      (call) => ((call[1] as RequestInit).headers as Record<string, string>).Authorization
    );
    expect(authHeaders).toContain('Bearer token-user-1');
    expect(authHeaders).toContain('Bearer token-role-upgraded');
  });
});
