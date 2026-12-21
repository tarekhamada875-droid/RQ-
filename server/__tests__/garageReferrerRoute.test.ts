import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestD1, type TestD1 } from '../db/testD1';
import { insertGarage } from '../db/repos/garages';
import { insertDelegate } from '../db/repos/delegates';

// The garage's referring delegate contact for the view-only renewal
// instructions: a garage reads ONLY its own referrer (from the session),
// garages without a delegate get `delegate: null` so the client falls back
// to the admin contact, and other roles are forbidden.

vi.mock('../sessionInfrastructure', () => ({
  requireWorkerAuth: vi.fn((_c, next) => next()),
}));

import { registerPackageRoutes } from '../packageRoutes';

let db: TestD1;

beforeEach(async () => {
  db = createTestD1();
  await insertDelegate(db, { id: 'd1', name: 'Delegate One', phone: ' 01011112222 ', status: 'active' });
  await insertGarage(db, { id: 'g1', name: 'Garage One', status: 'active', referrerId: 'd1', createdAt: 1, updatedAt: 1 });
  await insertGarage(db, { id: 'g2', name: 'Garage Two', status: 'active', createdAt: 1, updatedAt: 1 });
});

function createHarness(role: string, uid: string, entityId?: string) {
  const routes = new Map<string, (context: any) => Promise<any>>();
  const app: any = new Proxy({}, {
    get: (_target, method: string | symbol) => (path: string, ...handlers: unknown[]) => {
      if (method === 'get') routes.set(path, handlers[handlers.length - 1] as any);
      return app;
    },
  });
  registerPackageRoutes(app as any);
  return {
    async get(path: string) {
      const handler = routes.get(path);
      if (!handler) throw new Error(`no route: ${path}`);
      return handler({
        env: { DB: db },
        get: (key: string) => (key === 'user' ? { role, uid, entityId: entityId ?? uid } : undefined),
        req: { query: () => undefined },
        json: (data: any, status?: number) => ({ data, status: status || 200 }),
      });
    },
  };
}

describe('GET /api/garages/referrer', () => {
  it('returns the referring delegate name and phone for the session garage', async () => {
    const harness = createHarness('garage', 'device-uid-1', 'g1');
    const res = await harness.get('/api/garages/referrer');
    expect(res.status).toBe(200);
    expect(res.data).toEqual({
      success: true,
      delegate: { name: 'Delegate One', phone: '01011112222' },
    });
  });

  it('returns delegate null for a garage without a referrer', async () => {
    const harness = createHarness('garage', 'device-uid-1', 'g2');
    const res = await harness.get('/api/garages/referrer');
    expect(res.data).toEqual({ success: true, delegate: null });
  });

  it('forbids non-garage roles', async () => {
    const harness = createHarness('admin', 'admin-uid');
    const res = await harness.get('/api/garages/referrer');
    expect(res.status).toBe(403);
  });

  it('never leaks another garage referrer via query params', async () => {
    const harness = createHarness('garage', 'device-uid-1', 'g2');
    const res = await harness.get('/api/garages/referrer');
    expect(res.data.delegate).toBeNull();
  });
});
