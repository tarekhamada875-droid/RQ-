import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MockFirestore, mockAdminAuth, installDefaultWorkerTestSessionHeaders } from '../../server/workerTestFirestore';
import { getCairoDayBounds } from '../../server/projections';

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
installDefaultWorkerTestSessionHeaders(api, mockDb);

describe('BFF daily report reads — Worker-served day counts and day logs', () => {
  const operatorToken = 'test-operator-token-32-chars-long!!';
  const workerEnv = { BACKEND_OPERATOR_TOKEN: operatorToken };
  const garageId = 'worker-test-garage-daily-report';

  const seedLogsForDay = (dateId: string, count: number, ownerGarageId = garageId, idPrefix = dateId): void => {
    const { start } = getCairoDayBounds(dateId);
    for (let index = 0; index < count; index += 1) {
      mockDb.seed(`activity_logs/${idPrefix}-log-${String(index).padStart(4, '0')}`, {
        garageId: ownerGarageId,
        actionType: 'check_in',
        plateNumber: `plate-${index}`,
        timestamp: new Date(start.getTime() + (count - index) * 1000),
      });
    }
  };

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

  it('GET /api/garages/:id/reports/day-counts requires auth and validates its input', async () => {
    const unauthRes = await api.fetch(new Request(`http://localhost/api/garages/${garageId}/reports/day-counts?days=2026-11-10`));
    expect(unauthRes.status).toBe(401);

    const authHeaders = { 'Authorization': 'Bearer valid-admin-token' };

    const missingRes = await api.fetch(new Request(`http://localhost/api/garages/${garageId}/reports/day-counts`, { headers: authHeaders }), workerEnv);
    expect(missingRes.status).toBe(400);

    const malformedRes = await api.fetch(new Request(`http://localhost/api/garages/${garageId}/reports/day-counts?days=not-a-date`, { headers: authHeaders }), workerEnv);
    expect(malformedRes.status).toBe(400);

    const tooManyDays = Array.from({ length: 32 }, (_, i) => `2026-10-${String(i + 1).padStart(2, '0')}`).join(',');
    const tooManyRes = await api.fetch(new Request(`http://localhost/api/garages/${garageId}/reports/day-counts?days=${tooManyDays}`, { headers: authHeaders }), workerEnv);
    expect(tooManyRes.status).toBe(400);
  });

  it('GET /api/garages/:id/reports/day-counts counts each requested day in one round-trip', async () => {
    seedLogsForDay('2026-11-03', 3);
    seedLogsForDay('2026-11-10', 45);
    seedLogsForDay('2026-11-07', 0);
    seedLogsForDay('2026-11-10', 2, 'another-garage', 'other-2026-11-10');

    const days = encodeURIComponent('2026-11-03,2026-11-07,2026-11-10');
    const res = await api.fetch(new Request(`http://localhost/api/garages/${garageId}/reports/day-counts?days=${days}`, {
      headers: { 'Authorization': 'Bearer valid-admin-token' }
    }), workerEnv);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.success).toBe(true);
    expect(body.data.counts).toEqual({
      '2026-11-03': 3,
      '2026-11-07': 0,
      '2026-11-10': 45,
    });
  });

  it('GET /api/garages/:id/reports/day-logs (latest) returns the newest 200 of that garage and day only', async () => {
    seedLogsForDay('2026-11-10', 45);
    seedLogsForDay('2026-11-09', 10);
    seedLogsForDay('2026-11-10', 5, 'another-garage', 'other-2026-11-10');

    const res = await api.fetch(new Request(`http://localhost/api/garages/${garageId}/reports/day-logs?dateId=2026-11-10&mode=latest`, {
      headers: { 'Authorization': 'Bearer valid-admin-token' }
    }), workerEnv);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.success).toBe(true);
    expect(body.data.logs).toHaveLength(45);
    expect(body.data.hasMore).toBe(false);
    expect(body.data.logs.every((log: any) => log.garageId === garageId)).toBe(true);
    // Newest first: seeded newest is `log-0000`.
    expect(body.data.logs[0].id).toBe('2026-11-10-log-0000');
    expect(body.data.logs[44].id).toBe('2026-11-10-log-0044');
  });

  it('GET /api/garages/:id/reports/day-logs (all) pages through the whole day without repeating or skipping rows', async () => {
    seedLogsForDay('2026-11-14', 130);
    seedLogsForDay('2026-11-13', 5);

    const page1Res = await api.fetch(new Request(`http://localhost/api/garages/${garageId}/reports/day-logs?dateId=2026-11-14&mode=all&limit=100`, {
      headers: { 'Authorization': 'Bearer valid-admin-token' }
    }), workerEnv);
    expect(page1Res.status).toBe(200);
    const page1 = await page1Res.json() as any;
    expect(page1.data.logs).toHaveLength(100);
    expect(page1.data.hasMore).toBe(true);
    expect(page1.data.nextCursor).toBeTruthy();

    const page2Res = await api.fetch(new Request(`http://localhost/api/garages/${garageId}/reports/day-logs?dateId=2026-11-14&mode=all&limit=100&cursor=${encodeURIComponent(page1.data.nextCursor)}`, {
      headers: { 'Authorization': 'Bearer valid-admin-token' }
    }), workerEnv);
    expect(page2Res.status).toBe(200);
    const page2 = await page2Res.json() as any;
    expect(page2.data.logs).toHaveLength(30);
    expect(page2.data.hasMore).toBe(false);
    expect(page2.data.nextCursor).toBeNull();

    const page1Ids = page1.data.logs.map((log: any) => log.id);
    const page2Ids = page2.data.logs.map((log: any) => log.id);
    expect(new Set([...page1Ids, ...page2Ids]).size).toBe(130);
    expect(page1Ids.filter((id: string) => page2Ids.includes(id))).toEqual([]);
  });

  it('GET /api/garages/:id/reports/day-logs rejects a malformed dateId', async () => {
    const res = await api.fetch(new Request(`http://localhost/api/garages/${garageId}/reports/day-logs?dateId=garbage&mode=latest`, {
      headers: { 'Authorization': 'Bearer valid-admin-token' }
    }), workerEnv);
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error).toBe('INVALID_DATE_ID');
  });
});
