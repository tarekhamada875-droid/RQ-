import { describe, it, expect, beforeEach } from 'vitest';
import { MockFirestore, installDefaultWorkerTestSessionHeaders } from '../../server/workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../../server/workerTestD1';
import { createTestD1 } from '../../server/db/testD1';
import { insertGarage } from '../../server/db/repos/garages';
import { insertActivityLog } from '../../server/db/repos/activityLogs';
import { getCairoDayBounds } from '../../server/projections';

const mockDb = new MockFirestore();
const d1State: D1BackendTestState = { db: null };

import { api } from '../../server/api';
installDefaultWorkerTestSessionHeaders(api, mockDb, d1State);
installD1BackendEnv(api, d1State);

describe('BFF daily report reads — Worker-served day counts and day logs', () => {
  const operatorToken = 'test-operator-token-32-chars-long!!';
  const workerEnv = { BACKEND_OPERATOR_TOKEN: operatorToken };
  const garageId = 'worker-test-garage-daily-report';

  const seedLogsForDay = async (dateId: string, count: number, ownerGarageId = garageId, idPrefix = dateId): Promise<void> => {
    const { start } = getCairoDayBounds(dateId);
    for (let index = 0; index < count; index += 1) {
      await insertActivityLog(d1State.db!, {
        id: `${idPrefix}-log-${String(index).padStart(4, '0')}`,
        garageId: ownerGarageId,
        actionType: 'check_in',
        actorUid: null,
        actorRole: null,
        timestamp: start.getTime() + (count - index) * 1000,
        expireAt: null,
        createdAt: start.getTime() + (count - index) * 1000,
        payload: { plateNumber: `plate-${index}` }
      });
    }
  };

  beforeEach(async () => {
    d1State.db = createTestD1();
    mockDb.clear();
    await insertGarage(d1State.db!, {
      id: garageId, name: 'Worker Test Garage', hourlyRate: 10, createdAt: Date.now(), updatedAt: Date.now()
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
    await seedLogsForDay('2026-11-03', 3);
    await seedLogsForDay('2026-11-10', 45);
    await seedLogsForDay('2026-11-07', 0);
    await seedLogsForDay('2026-11-10', 2, 'another-garage', 'other-2026-11-10');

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

  it('PR H: day-counts returns exact counts for 5 days (including empty days) in a single scan', async () => {
    // PR H regression: the single-scan + in-memory bucketing must produce
    // the exact same counts map as the old per-day COUNT loop, including
    // for days with zero activity and days at the edges of the range.
    await seedLogsForDay('2026-12-01', 5);
    await seedLogsForDay('2026-12-03', 12);
    await seedLogsForDay('2026-12-05', 1);
    // 2026-12-02 and 2026-12-04 have zero activity — they must still appear
    // in the result with count 0.
    await seedLogsForDay('2026-12-03', 3, 'another-garage', 'other-2026-12-03');

    const days = encodeURIComponent('2026-12-01,2026-12-02,2026-12-03,2026-12-04,2026-12-05');
    const res = await api.fetch(new Request(`http://localhost/api/garages/${garageId}/reports/day-counts?days=${days}`, {
      headers: { 'Authorization': 'Bearer valid-admin-token' }
    }), workerEnv);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.success).toBe(true);
    expect(body.data.counts).toEqual({
      '2026-12-01': 5,
      '2026-12-02': 0,
      '2026-12-03': 12,
      '2026-12-04': 0,
      '2026-12-05': 1,
    });
  });

  it('GET /api/garages/:id/reports/day-logs (latest) returns the newest 200 of that garage and day only', async () => {
    await seedLogsForDay('2026-11-10', 45);
    await seedLogsForDay('2026-11-09', 10);
    await seedLogsForDay('2026-11-10', 5, 'another-garage', 'other-2026-11-10');

    const res = await api.fetch(new Request(`http://localhost/api/garages/${garageId}/reports/day-logs?dateId=2026-11-10&mode=latest`, {
      headers: { 'Authorization': 'Bearer valid-admin-token' }
    }), workerEnv);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.success).toBe(true);
    expect(body.data.logs).toHaveLength(45);
    expect(body.data.hasMore).toBe(false);
    expect(body.data.logs.every((log: any) => log.garageId === garageId)).toBe(true);
    expect(body.data.logs[0].id).toBe('2026-11-10-log-0000');
    expect(body.data.logs[44].id).toBe('2026-11-10-log-0044');
  });

  it('GET /api/garages/:id/reports/day-logs (all) pages through the whole day without repeating or skipping rows', async () => {
    await seedLogsForDay('2026-11-14', 130);
    await seedLogsForDay('2026-11-13', 5);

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
