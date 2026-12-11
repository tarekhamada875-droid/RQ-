import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { runLoginSmoke, buildSmokeSessionId, type LoginSmokeOptions } from '../../tools/release-smoke-login';

// Fixed values for deterministic tests. NEVER log these in real output — the
// redaction test below verifies they never appear in console output.
const TEST_PIN = '12345';
const TEST_BOOTSTRAP_TOKEN = 'bootstrap-token-abc';
const TEST_SESSION_TOKEN = 'session-token-xyz';
const TEST_UID = 'w_testuid123';

/** Builds a mock Response matching the global fetch contract. */
function mockResponse(status: number, body: unknown): Response {
  return {
    status,
    json: async () => body,
    ok: status >= 200 && status < 300
  } as Response;
}

/** Standard options for all tests; tests override the fetchImpl as needed. */
function baseOptions(overrides: Partial<LoginSmokeOptions> = {}): LoginSmokeOptions {
  return {
    baseUrl: 'https://smoke.test.local',
    adminPin: TEST_PIN,
    retryDelayMs: 0,
    maxNetworkRetries: 3,
    sleepImpl: async () => undefined,
    nowImpl: () => 1700000000000,
    ...overrides
  };
}

describe('release smoke login — buildSmokeSessionId', () => {
  it('produces a sessionId that satisfies isValidSessionId (8–128 chars, alphanumeric + hyphen)', () => {
    const sid = buildSmokeSessionId(1700000000000);
    expect(sid).toMatch(/^smoke-1700000000000-[0-9a-f]{8}$/);
    expect(sid.length).toBeGreaterThanOrEqual(8);
    expect(sid.length).toBeLessThanOrEqual(128);
    expect(/^[a-zA-Z0-9_-]+$/.test(sid)).toBe(true);
  });
});

describe('release smoke login — runLoginSmoke', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    logSpy.mockRestore();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  /** Extracts all text logged to console.log/warn/error as a single string. */
  function allLoggedText(): string {
    const calls = [...logSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls];
    return calls.map((args) => args.map(String).join(' ')).join('\n');
  }

  it('happy path: device-session 200 → verify-pin 200 + role + sessionToken → release 200', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/auth/device-session')) {
        return mockResponse(200, { success: true, uid: TEST_UID, token: TEST_BOOTSTRAP_TOKEN });
      }
      if (url.endsWith('/api/auth/verify-pin')) {
        return mockResponse(200, { success: true, role: 'admin', sessionToken: TEST_SESSION_TOKEN });
      }
      if (url.endsWith('/api/auth/release-admin-session')) {
        return mockResponse(200, { success: true });
      }
      return mockResponse(404, { error: 'NOT_FOUND' });
    }) as typeof fetch;

    const result = await runLoginSmoke({ ...baseOptions(), fetchImpl });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(3);

    // Verify the verify-pin call carried the bootstrap token + PIN.
    const verifyPinCall = (fetchImpl as ReturnType<typeof vi.fn>).mock.calls.find(
      ([url]) => typeof url === 'string' && url.endsWith('/api/auth/verify-pin')
    );
    expect(verifyPinCall).toBeDefined();
    const init = verifyPinCall![1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${TEST_BOOTSTRAP_TOKEN}`);
    const body = JSON.parse(init.body as string);
    expect(body.pin).toBe(TEST_PIN);
    expect(body.uid).toBe(TEST_UID);
  });

  it('auth rejection: verify-pin 401 → fail immediately, no retry', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/auth/device-session')) {
        return mockResponse(200, { success: true, uid: TEST_UID, token: TEST_BOOTSTRAP_TOKEN });
      }
      if (url.endsWith('/api/auth/verify-pin')) {
        return mockResponse(401, { success: false, error: 'UNAUTHORIZED' });
      }
      return mockResponse(404, { error: 'NOT_FOUND' });
    }) as typeof fetch;

    const result = await runLoginSmoke({ ...baseOptions(), fetchImpl });

    expect(result.ok).toBe(false);
    expect(result.failReason).toContain('verify-pin returned HTTP 401 UNAUTHORIZED');
    // device-session (1) + verify-pin (1) = 2 calls. No retry on HTTP 401.
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('device-session non-200 → fail with status + error code', async () => {
    const fetchImpl = vi.fn(async () => mockResponse(503, { success: false, error: 'SESSION_TOKEN_SECRET_MISSING' })) as typeof fetch;

    const result = await runLoginSmoke({ ...baseOptions(), fetchImpl });

    expect(result.ok).toBe(false);
    expect(result.failReason).toContain('device-session returned HTTP 503 SESSION_TOKEN_SECRET_MISSING');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('verify-pin 200 but missing sessionToken → fail', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/auth/device-session')) {
        return mockResponse(200, { success: true, uid: TEST_UID, token: TEST_BOOTSTRAP_TOKEN });
      }
      if (url.endsWith('/api/auth/verify-pin')) {
        return mockResponse(200, { success: true, role: 'admin' });
      }
      return mockResponse(404, { error: 'NOT_FOUND' });
    }) as typeof fetch;

    const result = await runLoginSmoke({ ...baseOptions(), fetchImpl });

    expect(result.ok).toBe(false);
    expect(result.failReason).toContain('missing success/role/sessionToken');
  });

  it('network error then success: retry works on fetch-level rejection', async () => {
    let deviceSessionAttempts = 0;
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/auth/device-session')) {
        deviceSessionAttempts += 1;
        if (deviceSessionAttempts < 2) throw new Error('ECONNREFUSED');
        return mockResponse(200, { success: true, uid: TEST_UID, token: TEST_BOOTSTRAP_TOKEN });
      }
      if (url.endsWith('/api/auth/verify-pin')) {
        return mockResponse(200, { success: true, role: 'admin', sessionToken: TEST_SESSION_TOKEN });
      }
      if (url.endsWith('/api/auth/release-admin-session')) {
        return mockResponse(200, { success: true });
      }
      return mockResponse(404, { error: 'NOT_FOUND' });
    }) as typeof fetch;

    const result = await runLoginSmoke({ ...baseOptions(), fetchImpl });

    expect(result.ok).toBe(true);
    // device-session called twice (first throws, second succeeds), then verify-pin, then release.
    expect(deviceSessionAttempts).toBe(2);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('device-session network error; retrying'));
  });

  it('network error exhausts retries → fail', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('ETIMEDOUT');
    }) as typeof fetch;

    const result = await runLoginSmoke({ ...baseOptions({ maxNetworkRetries: 2 }), fetchImpl });

    expect(result.ok).toBe(false);
    expect(result.failReason).toContain('device-session network error: ETIMEDOUT');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('release-admin-session failure is non-blocking (warning, not fail)', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/auth/device-session')) {
        return mockResponse(200, { success: true, uid: TEST_UID, token: TEST_BOOTSTRAP_TOKEN });
      }
      if (url.endsWith('/api/auth/verify-pin')) {
        return mockResponse(200, { success: true, role: 'admin', sessionToken: TEST_SESSION_TOKEN });
      }
      if (url.endsWith('/api/auth/release-admin-session')) {
        return mockResponse(500, { success: false, error: 'SERVER_ERROR' });
      }
      return mockResponse(404, { error: 'NOT_FOUND' });
    }) as typeof fetch;

    const result = await runLoginSmoke({ ...baseOptions(), fetchImpl });

    expect(result.ok).toBe(true);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('session cleanup returned HTTP 500 SERVER_ERROR');
  });

  it('PIN, bootstrap token, and session token NEVER appear in any logged output', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/auth/device-session')) {
        return mockResponse(200, { success: true, uid: TEST_UID, token: TEST_BOOTSTRAP_TOKEN });
      }
      if (url.endsWith('/api/auth/verify-pin')) {
        return mockResponse(401, { success: false, error: 'UNAUTHORIZED' });
      }
      return mockResponse(404, { error: 'NOT_FOUND' });
    }) as typeof fetch;

    await runLoginSmoke({ ...baseOptions(), fetchImpl });

    const logged = allLoggedText();
    // The PIN, bootstrap token, and session token must never appear in logs.
    expect(logged).not.toContain(TEST_PIN);
    expect(logged).not.toContain(TEST_BOOTSTRAP_TOKEN);
    expect(logged).not.toContain(TEST_SESSION_TOKEN);
  });

  it('network retry warning does not leak the PIN or tokens', async () => {
    let deviceSessionAttempts = 0;
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/auth/device-session')) {
        deviceSessionAttempts += 1;
        if (deviceSessionAttempts < 2) throw new Error('ECONNREFUSED');
        return mockResponse(200, { success: true, uid: TEST_UID, token: TEST_BOOTSTRAP_TOKEN });
      }
      if (url.endsWith('/api/auth/verify-pin')) {
        return mockResponse(200, { success: true, role: 'admin', sessionToken: TEST_SESSION_TOKEN });
      }
      if (url.endsWith('/api/auth/release-admin-session')) {
        return mockResponse(200, { success: true });
      }
      return mockResponse(404, { error: 'NOT_FOUND' });
    }) as typeof fetch;

    await runLoginSmoke({ ...baseOptions(), fetchImpl });

    const logged = allLoggedText();
    expect(logged).not.toContain(TEST_PIN);
    expect(logged).not.toContain(TEST_BOOTSTRAP_TOKEN);
    expect(logged).not.toContain(TEST_SESSION_TOKEN);
  });
});
