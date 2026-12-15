import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestD1, type TestD1 } from '../db/testD1';
import { insertGarage } from '../db/repos/garages';
import { activatePackageDoor, savePackageCatalogD1 } from '../db/writePort/packageWrites';

// The admin Income page (الدخل) reads /api/admin/income/summary and
// /api/admin/income/history. Both were rebuilt on package_sales after the
// credit model was retired — these tests pin the response shapes the client
// service and its print/CSV export consume.

vi.mock('../sessionInfrastructure', () => ({
  requireWorkerAuth: vi.fn((_c, next) => next()),
}));

import { registerPackageRoutes } from '../packageRoutes';

let db: TestD1;

beforeEach(async () => {
  db = createTestD1();
  await insertGarage(db, { id: 'g1', name: 'Garage One', status: 'active', createdAt: 1, updatedAt: 1 });
  await insertGarage(db, { id: 'g2', name: 'Garage Two', status: 'active', createdAt: 1, updatedAt: 1 });
  await savePackageCatalogD1(db, [
    { id: 'pkg_30', name: 'شهر كامل', days: 30, priceEgp: 450, delegateCommissionEgp: 0, availableToDelegates: true },
  ]);
  await activatePackageDoor(db, { actorUid: 'admin', actorRole: 'admin', garageId: 'g1', packageId: 'pkg_30', idempotencyKey: 'k1' });
  await activatePackageDoor(db, { actorUid: 'admin', actorRole: 'admin', garageId: 'g2', packageId: 'pkg_30', idempotencyKey: 'k2' });
});

function createHarness() {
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
        get: (key: string) => (key === 'user' ? { role: 'admin', uid: 'admin-1' } : undefined),
        req: { query: (key: string) => query[key] },
        json: (data: any, status?: number) => ({ data, status: status || 200 }),
      });
    },
  };
}

describe('admin income routes on package_sales', () => {
  it('summary returns the lifetime package revenue', async () => {
    const harness = createHarness();
    const res = await harness.get('/api/admin/income/summary');
    expect(res.status).toBe(200);
    expect(res.data.totalIncomeEgp).toBe(900);
  });

  it('history returns paged package-sale rows the client can render', async () => {
    const harness = createHarness();
    const res = await harness.get('/api/admin/income/history');
    expect(res.status).toBe(200);
    expect(res.data.rows.length).toBe(2);
    expect(res.data.hasMore).toBe(false);
    const row = res.data.rows[0];
    expect(row.garageName).toBeTruthy();
    expect(row.source).toBe('package_sale');
    expect(row.paymentAmountEgp).toBe(450);
    expect(row.days).toBe(30);
    expect(row.packageName).toBe('شهر كامل');
    expect(new Date(row.occurredAt).getTime()).not.toBeNaN();
  });

  it('history pages via the cursor', async () => {
    const harness = createHarness();
    const first = await harness.get('/api/admin/income/history', { limit: '1' });
    expect(first.data.rows.length).toBe(1);
    expect(first.data.hasMore).toBe(true);
    expect(first.data.nextCursor).toBeTruthy();

    const second = await harness.get('/api/admin/income/history', { limit: '1', cursor: first.data.nextCursor });
    expect(second.data.rows.length).toBe(1);
    expect(second.data.rows[0].id).not.toBe(first.data.rows[0].id);
  });
});
