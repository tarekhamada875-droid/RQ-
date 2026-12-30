import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestD1 } from './db/testD1';
import { enforceWorkerFinancialRateLimit } from './financialRateLimit';

function makeContext(env: Record<string, unknown>) {
  return {
    env,
    get: (key: string) => key === 'user' ? { uid: 'actor-1' } : undefined,
    req: { header: () => '203.0.113.9', path: '/api/test' },
    json: (data: unknown, status?: number) => ({ data, status: status ?? 200 }),
  } as any;
}

afterEach(() => vi.restoreAllMocks());

describe('enforceWorkerFinancialRateLimit', () => {
  it('fails closed when D1 is missing', async () => {
    const next = vi.fn(async () => undefined);

    const response: any = await enforceWorkerFinancialRateLimit(makeContext({}), next);

    expect(response.status).toBe(503);
    expect(response.data).toMatchObject({
      success: false,
      error: 'RATE_LIMITER_UNAVAILABLE',
      code: 'RATE_LIMITER_UNAVAILABLE',
    });
    expect(next).not.toHaveBeenCalled();
  });

  it('fails closed when the D1 limiter throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const next = vi.fn(async () => undefined);
    const db = { prepare: () => { throw new Error('D1_DOWN'); } };

    const response: any = await enforceWorkerFinancialRateLimit(makeContext({ DB: db }), next);

    expect(response.status).toBe(503);
    expect(response.data.error).toBe('RATE_LIMITER_UNAVAILABLE');
    expect(next).not.toHaveBeenCalled();
  });

  it('continues when the limiter allows the request', async () => {
    const next = vi.fn(async () => undefined);

    const response: any = await enforceWorkerFinancialRateLimit(makeContext({ DB: createTestD1() }), next);

    expect(response).toBeUndefined();
    expect(next).toHaveBeenCalledTimes(1);
  });
});
