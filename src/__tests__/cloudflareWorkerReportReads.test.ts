import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MockFirestore, mockAdminAuth, installDefaultWorkerTestSessionHeaders } from '../../server/workerTestFirestore';

const mockDb = new MockFirestore();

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
installDefaultWorkerTestSessionHeaders(api, mockDb);

describe('BFF garage report reads — Worker-served daily_stats', () => {
  const operatorToken = 'test-operator-token-32-chars-long!!';
  const workerEnv = { BACKEND_OPERATOR_TOKEN: operatorToken };
  const garageId = 'worker-test-garage-reports';

  beforeEach(() => {
    mockDb.clear();
    mockDb.seed(`garages/${garageId}`, {
      name: 'Worker Test Garage',
      hourlyRate: 10,
      carsInside: 0,
      todayRevenue: 0,
      totalRevenue: 0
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

    mockDb.seed(`garages/${garageId}/daily_stats/${today}`, { dateId: today, revenue: 120, count: 8 });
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
    mockDb.seed(`garages/${garageId}/daily_stats/${keyOf(0)}`, { dateId: keyOf(0), revenue: 100, count: 5 });
    mockDb.seed(`garages/${garageId}/daily_stats/${keyOf(5)}`, { dateId: keyOf(5), revenue: 50, count: 2 });
    // Zero-revenue, zero-count day: counted in daysWithData only when it has data.
    mockDb.seed(`garages/${garageId}/daily_stats/${keyOf(10)}`, { dateId: keyOf(10), revenue: 0, count: 0 });
    // Outside the window: must be excluded.
    mockDb.seed(`garages/${garageId}/daily_stats/${keyOf(45)}`, { dateId: keyOf(45), revenue: 999, count: 40 });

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
