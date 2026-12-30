import { afterEach, describe, expect, it, vi } from 'vitest';


vi.mock('./sessionInfrastructure', () => ({
  requireWorkerAuth: vi.fn((_c, next) => next()),
  WORKER_SESSION_DEFINITIONS: {},
  sessionIndexPath: () => '',
}));
vi.mock('./db/writePort/pinRepo', () => ({
  checkPinAvailabilityAcrossAllD1: vi.fn(),
  planEntityPinSaveD1: vi.fn(),
}));
vi.mock('./workerPinRateLimiter', () => ({
  checkWorkerPinRateLimit: vi.fn(),
  resetWorkerPinRateLimit: vi.fn(),
}));

import { registerPeoplePinRoutes } from './peoplePinRoutes';
import { checkPinAvailabilityAcrossAllD1, planEntityPinSaveD1 } from './db/writePort/pinRepo';
import { checkWorkerPinRateLimit, resetWorkerPinRateLimit } from './workerPinRateLimiter';

afterEach(() => vi.clearAllMocks());

function buildContext(user: any, env: any = {}) {
  return {
    get: (key: string) => (key === 'user' ? user : undefined),
    env,
    req: {
      json: async () => ({ entityType: 'garages', entityId: 'garage-1', newPin: '54321' }),
      header: () => '203.0.113.9'
    },
    json: (data: any, status?: number) => ({ data, status: status || 200 })
  };
}

function createHarness() {
  const routes = new Map<string, (context: any) => Promise<any>>();
  const app: any = new Proxy({}, {
    get: (_target, method: string | symbol) => (path: string, ...handlers: unknown[]) => {
      const handler = handlers[handlers.length - 1];
      if (typeof handler === 'function') routes.set(`${String(method).toUpperCase()} ${path}`, handler as (context: any) => Promise<any>);
      return app;
    }
  });
  registerPeoplePinRoutes(app);
  return routes.get('POST /api/people/update-pin')!;
}

describe('POST /api/people/update-pin — probe guard (audit 2026-11-21)', () => {
  it('fails closed with 503 when the limiter ERRORS while the binding is present', async () => {
    const handler = createHarness();
    vi.mocked(checkWorkerPinRateLimit).mockRejectedValue(new Error('DO_SEV_FAILURE'));

    const response = await handler(buildContext({ role: 'garage', uid: 'u1', entityId: 'garage-1' }, { DB: { fake: true }, PIN_RATE_LIMITER: { fake: true } }));

    expect(response.status).toBe(503);
    expect(response.data.error).toBe('RATE_LIMITER_UNAVAILABLE');
    expect(checkPinAvailabilityAcrossAllD1).not.toHaveBeenCalled();
  });

  it('proceeds to availability when the DO binding is absent (dev/test harness)', async () => {
    const handler = createHarness();
    vi.mocked(checkWorkerPinRateLimit).mockResolvedValue({ allowed: true });
    vi.mocked(checkPinAvailabilityAcrossAllD1).mockResolvedValue({ taken: true, name: 'x', role: 'garage' } as any);

    const response = await handler(buildContext({ role: 'garage', uid: 'u1', entityId: 'garage-1' }, { DB: { fake: true } }));

    // PR M10: unified PIN-conflict contract — 409 + machine code.
    expect(response.status).toBe(409);
    // The limiter was never consulted (no binding) — the probe falls through
    // to availability with a loud warning in the logs.
    expect(checkWorkerPinRateLimit).not.toHaveBeenCalled();
    expect(checkPinAvailabilityAcrossAllD1).toHaveBeenCalled();
  });

  it('fails closed when production has no limiter binding', async () => {
    const handler = createHarness();

    const response = await handler(buildContext({ role: 'garage', uid: 'u1', entityId: 'garage-1' }, { DB: { fake: true }, ENVIRONMENT: 'production' }));

    expect(response.status).toBe(503);
    expect(response.data.error).toBe('RATE_LIMITER_UNAVAILABLE');
    expect(checkWorkerPinRateLimit).not.toHaveBeenCalled();
    expect(checkPinAvailabilityAcrossAllD1).not.toHaveBeenCalled();
  });

  it('returns 429 when the limiter denies the probe', async () => {
    const handler = createHarness();
    vi.mocked(checkWorkerPinRateLimit).mockResolvedValue({ allowed: false, resetAt: 12345, bucket: 'ip' });

    const response = await handler(buildContext({ role: 'garage', uid: 'u1', entityId: 'garage-1' }, { DB: { fake: true }, PIN_RATE_LIMITER: { fake: true } }));

    expect(response.status).toBe(429);
    expect(response.data.error).toBe('RATE_LIMIT_EXCEEDED');
    expect(response.data.resetAt).toBe(12345);
    expect(checkPinAvailabilityAcrossAllD1).not.toHaveBeenCalled();
  });

  it('hides the colliding PIN owner name from non-admin callers but keeps the role', async () => {
    const handler = createHarness();
    vi.mocked(checkWorkerPinRateLimit).mockResolvedValue({ allowed: true });
    vi.mocked(checkPinAvailabilityAcrossAllD1).mockResolvedValue({ taken: true, name: 'جراج حسن', role: 'garage' } as any);

    const response = await handler(buildContext({ role: 'garage', uid: 'u1', entityId: 'garage-1' }, { DB: { fake: true }, PIN_RATE_LIMITER: { fake: true } }));

    expect(response.status).toBe(409);
    expect(response.data.error).toBe('PIN_ALREADY_TAKEN');
    expect(response.data.takenBy).toEqual({ name: '', role: 'garage' });
  });

  it('still discloses the owner name to admins (they can list all accounts anyway)', async () => {
    const handler = createHarness();
    vi.mocked(checkWorkerPinRateLimit).mockResolvedValue({ allowed: true });
    vi.mocked(checkPinAvailabilityAcrossAllD1).mockResolvedValue({ taken: true, name: 'جراج حسن', role: 'garage' } as any);

    const response = await handler(buildContext({ role: 'admin', uid: 'admin-1' }, { DB: { fake: true }, PIN_RATE_LIMITER: { fake: true } }));

    expect(response.status).toBe(409);
    expect(response.data.takenBy).toEqual({ name: 'جراج حسن', role: 'garage' });
  });

  it('resets the PIN rate limiter on success so the next attempt is not throttled', async () => {
    const handler = createHarness();
    vi.mocked(checkWorkerPinRateLimit).mockResolvedValue({ allowed: true });
    vi.mocked(checkPinAvailabilityAcrossAllD1).mockResolvedValue({ taken: false });
    vi.mocked(planEntityPinSaveD1).mockResolvedValue({
      before: [],
      after: [],
      ownershipGuard: { sql: '1 = 1', params: [] },
      lookupHash: 'lookup-hash',
      pinDocId: 'garage-1',
    });
    vi.mocked(resetWorkerPinRateLimit).mockResolvedValue(undefined);

    const fakeDb = {
      prepare: () => ({ bind: () => ({ first: async () => ({ id: 'garage-1', updatedAt: null }) }) }),
      batch: async () => [{ meta: { changes: 1 } }],
    };
    const response = await handler(buildContext({ role: 'admin', uid: 'admin-1' }, { DB: fakeDb, PIN_RATE_LIMITER: { fake: true }, SESSION_TOKEN_SECRET: 'test-secret-0123456789abcdef' }));

    expect(response.status).toBe(200);
    expect(response.data).toEqual({ success: true });
    // The limiter must have been reset on the success path.
    expect(resetWorkerPinRateLimit).toHaveBeenCalledTimes(1);
    expect(resetWorkerPinRateLimit).toHaveBeenCalledWith({ fake: true }, 'admin-1', '203.0.113.9', '54321');
  });

  it('returns not found without writing a PIN for a missing entity', async () => {
    const handler = createHarness();
    vi.mocked(checkWorkerPinRateLimit).mockResolvedValue({ allowed: true });
    vi.mocked(checkPinAvailabilityAcrossAllD1).mockResolvedValue({ taken: false });
    const batch = vi.fn();
    const fakeDb = {
      prepare: () => ({ bind: () => ({ first: async () => null }) }),
      batch,
    };

    const response = await handler(buildContext({ role: 'admin', uid: 'admin-1' }, { DB: fakeDb, PIN_RATE_LIMITER: { fake: true }, SESSION_TOKEN_SECRET: 'test-secret-0123456789abcdef' }));

    expect(response.status).toBe(404);
    expect(response.data.error).toBe('GARAGE_NOT_FOUND');
    expect(planEntityPinSaveD1).not.toHaveBeenCalled();
    expect(batch).not.toHaveBeenCalled();
  });
});
