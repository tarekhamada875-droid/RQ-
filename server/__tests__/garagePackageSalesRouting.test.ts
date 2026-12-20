import { beforeEach, describe, expect, it } from 'vitest';
import { installD1BackendEnv, installWorkerTestSessionHeaders, type D1BackendTestState } from '../workerTestD1';
import { createTestD1, type TestD1 } from '../db/testD1';
import { insertGarage } from '../db/repos/garages';
import { __resetAllAuthCachesForTests } from '../authCache';
import { api } from '../api';

// Regression suite for the garage's own package-history route, exercised
// through the REAL Hono router and REAL auth middleware (not handler-level
// mocks). Covers two production bugs:
//   1. GET /api/garages/package-sales was shadowed by the parameterized
//      GET /api/garages/:id route (registered earlier), so every garage
//      got 403 "Garage scope required" and the history page never loaded.
//   2. The composite-cursor WHERE clause let its OR-group escape the
//      garage scope on page 2+, leaking other garages' sales.

const d1State: D1BackendTestState = { db: null };
installWorkerTestSessionHeaders(api as any, d1State);
installD1BackendEnv(api as any, d1State);

let db: TestD1;

async function insertSale(id: string, garageId: string, createdAt: number) {
  await db.prepare(
    'INSERT INTO package_sales (id, garageId, delegateId, packageId, packageName, days, priceEgp, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(id, garageId, null, 'pkg_30', 'شهر كامل', 30, 450, createdAt).run();
}

function garageGet(path: string) {
  return api.fetch(new Request(`http://localhost${path}`, {
    headers: { Authorization: 'Bearer valid-garage-token-g1' }
  }), {});
}

beforeEach(async () => {
  db = createTestD1();
  d1State.db = db;
  __resetAllAuthCachesForTests();
  await insertGarage(db, { id: 'g1', name: 'Garage One', status: 'active', createdAt: 1, updatedAt: 1 });
  await insertGarage(db, { id: 'g2', name: 'Garage Two', status: 'active', createdAt: 1, updatedAt: 1 });
});

describe('GET /api/garages/package-sales through the real router', () => {
  it('returns the garage own sales (was shadowed by /api/garages/:id before the fix)', async () => {
    await insertSale('sale-1', 'g1', 1000);

    const res = await garageGet('/api/garages/package-sales?limit=50');
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.sales).toHaveLength(1);
    expect(body.sales[0].id).toBe('sale-1');
  });

  it('keeps the parameterized garage detail route working after moving it last', async () => {
    const res = await garageGet('/api/garages/g1');
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.success).toBe(true);
  });

  it('never leaks another garage sales while paging', async () => {
    // g1: 'b' newest (2000), 'a' older (1000). g2: 'a2' also at 2000 with a
    // smaller id than the cursor — the exact row an unscoped OR-group leaked.
    await insertSale('b', 'g1', 2000);
    await insertSale('a', 'g1', 1000);
    await insertSale('a2', 'g2', 2000);

    const page1Res = await garageGet('/api/garages/package-sales?limit=1');
    expect(page1Res.status).toBe(200);
    const page1 = await page1Res.json() as any;
    expect(page1.sales).toHaveLength(1);
    expect(page1.sales[0].id).toBe('b');
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBe('2000.b');

    const page2Res = await garageGet(`/api/garages/package-sales?limit=1&before=${encodeURIComponent(page1.nextCursor)}`);
    expect(page2Res.status).toBe(200);
    const page2 = await page2Res.json() as any;

    const all = [...page1.sales, ...page2.sales];
    expect(all.every((sale: any) => sale.garageId === 'g1')).toBe(true);
    expect(all.map((sale: any) => sale.id).sort()).toEqual(['a', 'b']);
  });
});
