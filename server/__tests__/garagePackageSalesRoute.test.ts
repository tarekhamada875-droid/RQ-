import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestD1, type TestD1 } from '../db/testD1';
import { insertGarage } from '../db/repos/garages';
import { savePackageCatalogD1, activatePackageDoor } from '../db/writePort/packageWrites';

// The garage's own charge-history page: a garage reads ONLY its own sales,
// the garageId comes from the session (never the query string), and the
// list is paged newest-first.

vi.mock('../sessionInfrastructure', () => ({
  requireWorkerAuth: vi.fn((_c, next) => next()),
}));

import { registerPackageRoutes } from '../packageRoutes';

let db: TestD1;
let garageId = 'g1';

beforeEach(async () => {
  db = createTestD1();
  garageId = 'g1';
  await insertGarage(db, { id: garageId, name: 'Garage One', status: 'active', createdAt: 1, updatedAt: 1 });
  await insertGarage(db, { id: 'g2', name: 'Garage Two', status: 'active', createdAt: 1, updatedAt: 1 });
  await savePackageCatalogD1(db, [
    { id: 'pkg_30', name: 'شهر كامل', days: 30, priceEgp: 450, availableToDelegates: true },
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
        // Production shape: `uid` is the device bootstrap identity and is
        // DIFFERENT from the garage doc id, which lives in `garageId`/`entityId`
        // (session index). The route must scope by the entity, never by uid.
        get: (key: string) => (key === 'user' ? { role, uid, garageId: role === 'garage' ? (entityId ?? uid) : null, entityId: entityId ?? uid } : undefined),
        req: { query: (key: string) => query[key] },
        json: (data: any, status?: number) => ({ data, status: status || 200 }),
      });
    },
  };
}

describe('GET /api/garages/package-sales', () => {
  it('returns the garage own sales, newest first', async () => {
    await activatePackageDoor(db, { actorUid: 'admin', actorRole: 'admin', garageId, packageId: 'pkg_30', idempotencyKey: 'k1' });
    await activatePackageDoor(db, { actorUid: 'admin', actorRole: 'admin', garageId, packageId: 'pkg_30', idempotencyKey: 'k2' });

    const harness = createHarness('garage', 'device-uid-1', garageId);
    const res = await harness.get('/api/garages/package-sales');
    expect(res.status).toBe(200);
    expect(res.data.sales.length).toBe(2);
    expect(res.data.sales[0].createdAt).toBeGreaterThanOrEqual(res.data.sales[1].createdAt);
    expect(res.data.hasMore).toBe(false);
  });

  it('never leaks another garage sales', async () => {
    await activatePackageDoor(db, { actorUid: 'admin', actorRole: 'admin', garageId, packageId: 'pkg_30', idempotencyKey: 'k1' });
    await activatePackageDoor(db, { actorUid: 'admin', actorRole: 'admin', garageId: 'g2', packageId: 'pkg_30', idempotencyKey: 'k2' });

    const harness = createHarness('garage', 'device-uid-1', garageId);
    const res = await harness.get('/api/garages/package-sales');
    expect(res.data.sales.length).toBe(1);
  });

  it('scopes by the session entity id, never by uid (production regression: uid is the device identity)', async () => {
    await activatePackageDoor(db, { actorUid: 'admin', actorRole: 'admin', garageId, packageId: 'pkg_30', idempotencyKey: 'k1' });

    const harness = createHarness('garage', 'device-uid-1', garageId);
    const res = await harness.get('/api/garages/package-sales');
    expect(res.status).toBe(200);
    expect(res.data.sales.length).toBe(1);
  });

  it('refuses non-garage roles', async () => {
    const harness = createHarness('admin', 'admin-1');
    const res = await harness.get('/api/garages/package-sales');
    expect(res.status).toBe(403);
  });
});

describe('GET /api/admin/garage-sales', () => {
  it('lets the admin read any garage sales by garageId, newest first', async () => {
    await activatePackageDoor(db, { actorUid: 'admin', actorRole: 'admin', garageId: 'g1', packageId: 'pkg_30', idempotencyKey: 'a1' });
    await activatePackageDoor(db, { actorUid: 'admin', actorRole: 'admin', garageId: 'g2', packageId: 'pkg_30', idempotencyKey: 'a2' });

    const harness = createHarness('admin', 'admin-1');
    const res = await harness.get('/api/admin/garage-sales', { garageId: 'g2' });
    expect(res.status).toBe(200);
    expect(res.data.sales.length).toBe(1);
    expect(res.data.sales[0].garageId).toBe('g2');
  });

  it('refuses non-admin roles', async () => {
    const harness = createHarness('garage', 'device-uid-1', 'g1');
    const res = await harness.get('/api/admin/garage-sales', { garageId: 'g1' });
    expect(res.status).toBe(403);
  });

  it('rejects a missing garageId', async () => {
    const harness = createHarness('admin', 'admin-1');
    // The harness bypasses withErrorHandler; in production the ValidationError
    // maps to a 400 response.
    await expect(harness.get('/api/admin/garage-sales')).rejects.toThrow('garageId is required');
  });
});
