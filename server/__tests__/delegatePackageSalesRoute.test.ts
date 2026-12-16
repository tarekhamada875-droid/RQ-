import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestD1, type TestD1 } from '../db/testD1';
import { insertGarage } from '../db/repos/garages';
import { insertDelegate } from '../db/repos/delegates';
import { activatePackageDoor, savePackageCatalogD1 } from '../db/writePort/packageWrites';

// The delegate's sales record: GET /api/delegates/package-sales returns only
// the calling delegate's sales, newest first, and refuses other roles.

vi.mock('../sessionInfrastructure', () => ({
  requireWorkerAuth: vi.fn((_c, next) => next()),
}));

import { registerPackageRoutes } from '../packageRoutes';

let db: TestD1;

beforeEach(async () => {
  db = createTestD1();
  await insertGarage(db, { id: 'g1', name: 'Garage One', status: 'active', createdAt: 1, updatedAt: 1 });
  await insertDelegate(db, { id: 'd1', name: 'Delegate One', status: 'active', updatedAt: 1 });
  await insertDelegate(db, { id: 'd2', name: 'Delegate Two', status: 'active', updatedAt: 1 });
  await savePackageCatalogD1(db, [
    { id: 'pkg_30', name: 'شهر كامل', days: 30, priceEgp: 450, delegateCommissionEgp: 50, availableToDelegates: true },
  ]);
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
    async get(path: string, query: Record<string, string> = {}) {
      const handler = routes.get(path);
      if (!handler) throw new Error(`no route: ${path}`);
      return handler({
        env: { DB: db },
        // Production shape: `uid` is the device bootstrap identity and is DIFFERENT
        // from the delegate doc id, which lives in `entityId` (session index).
        // The route must scope by the entity, never by uid.
        get: (key: string) => (key === 'user' ? { role, uid, garageId: role === 'garage' ? (entityId ?? uid) : null, entityId: entityId ?? uid } : undefined),
        req: { query: (key: string) => query[key] },
        json: (data: any, status?: number) => ({ data, status: status || 200 }),
      });
    },
  };
}

describe('GET /api/delegates/package-sales', () => {
  it('returns the delegate own sales with the garage name', async () => {
    await activatePackageDoor(db, {
      actorUid: 'd1', actorRole: 'delegate', garageId: 'g1', packageId: 'pkg_30', delegateId: 'd1', idempotencyKey: 'k1',
    });
    const harness = createHarness('delegate', 'device-uid-1', 'd1');
    const res = await harness.get('/api/delegates/package-sales');
    expect(res.status).toBe(200);
    expect(res.data.sales.length).toBe(1);
    expect(res.data.sales[0].garageName).toBe('Garage One');
    expect(res.data.sales[0].packageName).toBe('شهر كامل');
    expect(res.data.sales[0].commissionEgp).toBe(50);
  });

  it('never leaks another delegate sales', async () => {
    await activatePackageDoor(db, {
      actorUid: 'd1', actorRole: 'delegate', garageId: 'g1', packageId: 'pkg_30', delegateId: 'd1', idempotencyKey: 'k1',
    });
    await activatePackageDoor(db, {
      actorUid: 'd2', actorRole: 'delegate', garageId: 'g1', packageId: 'pkg_30', delegateId: 'd2', idempotencyKey: 'k2',
    });
    const harness = createHarness('delegate', 'device-uid-1', 'd1');
    const res = await harness.get('/api/delegates/package-sales');
    expect(res.data.sales.length).toBe(1);
  });

  it('refuses non-delegate roles', async () => {
    const harness = createHarness('garage', 'g1');
    const res = await harness.get('/api/delegates/package-sales');
    expect(res.status).toBe(403);
  });
});
