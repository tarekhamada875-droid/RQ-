import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MockFirestore, mockAdminAuth, installDefaultWorkerTestSessionHeaders } from '../../server/workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../../server/workerTestD1';
import { createTestD1 } from '../../server/db/testD1';
import { insertGarage } from '../../server/db/repos/garages';
import { insertDailyStats } from '../../server/db/repos/dailyStats';

const mockDb = new MockFirestore();
const d1State: D1BackendTestState = { db: null };

vi.mock('../../server/firebaseAdmin', () => ({
  get adminDb() {
    return mockDb;
  },
  adminAuth: mockAdminAuth,
  firebaseConfig: {},
  initializeFirebaseAdmin: () => {},
  isFirebaseAdminInitialized: () => true,
  FieldValue: { increment: (v: number) => ({ __op: 'increment', value: v }) },
}));

import { api } from '../../server/api';
import { getCairoDateKey } from '../../server/projections';
installDefaultWorkerTestSessionHeaders(api, mockDb, d1State);
installD1BackendEnv(api, d1State);

describe('BFF garage report reads — Worker-served daily_stats', () => {
  const operatorToken = 'test-operator-token-32-chars-long!!';
  const workerEnv = { BACKEND_OPERATOR_TOKEN: operatorToken };
  const garageId = 'worker-test-garage-reports';

  beforeEach(async () => {
    d1State.db = createTestD1();
    mockDb.clear();
    await insertGarage(d1State.db!, {
      id: garageId, name: 'Worker Test Garage', hourlyRate: 10, createdAt: Date.now(), updatedAt: Date.now()
    });
  });

  it('GET /api/garages/:id/reports/today-stats serves today\'s daily_stats doc and null when absent', async () => {
    const unauthRes = await api.fetch(new Request(`http://localhost/api/garages/${garageId}/reports/today-stats`));
    expect(unauthRes.status).toBe(401);

    const today = getCairoDateKey(new Date());
    const absentRes = await api.fetch(new Request(`http://localhost/api/garages/${garageId}/reports/today-stats`, {
      headers: { 'Authorization': 'Bearer valid-admin-token' }
    }), workerEnv);
    expect(absentRes.status).toBe(200);
    expect(((await absentRes.json()) as any).data.stats).toBeNull();

    await insertDailyStats(d1State.db!, garageId, today, {
      count: 8,
      limit: 20,
      revenue: 120,
      reportAggregateVersion: 1,
      report: { entriesByHour: { '10': 8 }, totalAmount: 120 },
      createdAt: Date.now()
    });
    const presentRes = await api.fetch(new Request(`http://localhost/api/garages/${garageId}/reports/today-stats`, {
      headers: { 'Authorization': 'Bearer valid-admin-token' }
    }), workerEnv);
    expect(presentRes.status).toBe(200);
    const presentBody = await presentRes.json() as any;
    expect(presentBody.success).toBe(true);
    expect(presentBody.data.dateId).toBe(today);
    expect(presentBody.data.stats).toMatchObject({ revenue: 120, count: 8 });
  });

  it('GET /api/garages/:id/reports/monthly-revenue sums only the last 30 Cairo days', async () => {
    const today = new Date();
    const keyOf = (daysAgo: number) => {
      const date = new Date(today);
      date.setDate(date.getDate() - daysAgo);
      return getCairoDateKey(date);
    };

    // Inside the window: three days with data.
    await insertDailyStats(d1State.db!, garageId, keyOf(0), {
      count: 5, limit: 20, revenue: 100, reportAggregateVersion: 1, createdAt: Date.now()
    });
    await insertDailyStats(d1State.db!, garageId, keyOf(5), {
      count: 2, limit: 20, revenue: 50, reportAggregateVersion: 1, createdAt: Date.now()
    });
    // Zero-revenue, zero-count day: counted in daysWithData only when it has data.
    await insertDailyStats(d1State.db!, garageId, keyOf(10), {
      count: 0, limit: 20, revenue: 0, reportAggregateVersion: 1, createdAt: Date.now()
    });
    // Outside the window: must be excluded.
    await insertDailyStats(d1State.db!, garageId, keyOf(45), {
      count: 40, limit: 20, revenue: 999, reportAggregateVersion: 1, createdAt: Date.now()
    });

    const response = await api.fetch(new Request(`http://localhost/api/garages/${garageId}/reports/monthly-revenue`, {
      headers: { 'Authorization': 'Bearer valid-admin-token' }
    }), workerEnv);
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body.success).toBe(true);
    expect(body.data.totalRevenue).toBe(150);
    expect(body.data.daysWithData).toBe(2);
  });
});
