import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MockFirestore, mockAdminAuth, installDefaultWorkerTestSessionHeaders } from '../../server/workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../../server/workerTestD1';
import { createTestD1 } from '../../server/db/testD1';
import { insertGarage } from '../../server/db/repos/garages';
import { insertActivityLog } from '../../server/db/repos/activityLogs';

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
installDefaultWorkerTestSessionHeaders(api, mockDb, d1State);
installD1BackendEnv(api, d1State);

describe('BFF garage subscriber reads — Worker-served subscribers and credit-grant logs', () => {
  const operatorToken = 'test-operator-token-32-chars-long!!';
  const workerEnv = { BACKEND_OPERATOR_TOKEN: operatorToken };
  const garageId = 'worker-test-garage-subscribers';

  beforeEach(async () => {
    d1State.db = createTestD1();
    mockDb.clear();
    await insertGarage(d1State.db!, {
      id: garageId, name: 'Worker Test Garage', hourlyRate: 10, createdAt: Date.now(), updatedAt: Date.now()
    });
  });

  it('GET /api/garages/:id/subscribers requires auth', async () => {
    const res = await api.fetch(new Request(`http://localhost/api/garages/${garageId}/subscribers`));
    expect(res.status).toBe(401);
  });

  it('GET /api/garages/:id/subscribers pages through subscribers with cursors without repeating or skipping rows', async () => {
    for (let index = 0; index < 55; index += 1) {
      await d1State.db!.prepare(
        'INSERT INTO subscribers (garageId, id, plateNumber, plateNumberRaw, startDate, endDate, status, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).bind(garageId, `sub-${index}`, `plate-${index}`, `plate-${index}`, '2026-10-01', '2026-11-01', 'active',
        new Date(2026, 9, 13, 0, 0, index).getTime(), new Date(2026, 9, 13, 0, 0, index).getTime()).run();
    }

    const page1Res = await api.fetch(new Request(`http://localhost/api/garages/${garageId}/subscribers`, {
      headers: { 'Authorization': 'Bearer valid-admin-token' }
    }), workerEnv);
    expect(page1Res.status).toBe(200);
    const page1 = await page1Res.json() as any;
    expect(page1.success).toBe(true);
    expect(page1.data.garageId).toBe(garageId);
    expect(page1.data.subscribers).toHaveLength(50);
    expect(page1.data.hasMore).toBe(true);
    expect(page1.data.nextCursor).toBeTruthy();

    const page2Res = await api.fetch(new Request(`http://localhost/api/garages/${garageId}/subscribers?cursor=${encodeURIComponent(page1.data.nextCursor)}`, {
      headers: { 'Authorization': 'Bearer valid-admin-token' }
    }), workerEnv);
    expect(page2Res.status).toBe(200);
    const page2 = await page2Res.json() as any;
    expect(page2.data.subscribers).toHaveLength(5);
    expect(page2.data.hasMore).toBe(false);
    expect(page2.data.nextCursor).toBeNull();

    const page1Ids = page1.data.subscribers.map((s: any) => s.id);
    const page2Ids = page2.data.subscribers.map((s: any) => s.id);
    expect(new Set([...page1Ids, ...page2Ids]).size).toBe(55);
    expect(page1Ids.filter((id: string) => page2Ids.includes(id))).toEqual([]);
  });

  it('GET /api/garages/:id/subscribers/by-plate returns the matching subscriber, null for unknown plates, and 400 without a plate', async () => {
    await d1State.db!.prepare(
      'INSERT INTO subscribers (garageId, id, plateNumber, plateNumberRaw, startDate, endDate, status, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(garageId, 'sub-plate', 'ABC 123', 'ABC123', '2026-10-01', '2026-11-01', 'active', Date.now(), Date.now()).run();

    const missingRes = await api.fetch(new Request(`http://localhost/api/garages/${garageId}/subscribers/by-plate`, {
      headers: { 'Authorization': 'Bearer valid-admin-token' }
    }), workerEnv);
    expect(missingRes.status).toBe(400);
    expect(((await missingRes.json()) as any).error).toBe('PLATE_REQUIRED');

    const missRes = await api.fetch(new Request(`http://localhost/api/garages/${garageId}/subscribers/by-plate?plate=UNKNOWN`, {
      headers: { 'Authorization': 'Bearer valid-admin-token' }
    }), workerEnv);
    expect(missRes.status).toBe(200);
    expect(((await missRes.json()) as any).data.subscriber).toBeNull();

    const hitRes = await api.fetch(new Request(`http://localhost/api/garages/${garageId}/subscribers/by-plate?plate=ABC123`, {
      headers: { 'Authorization': 'Bearer valid-admin-token' }
    }), workerEnv);
    expect(hitRes.status).toBe(200);
    const hit = await hitRes.json() as any;
    expect(hit.success).toBe(true);
    expect(hit.data.subscriber).toMatchObject({ plateNumberRaw: 'ABC123' });
  });

  it('GET /api/garages/:id/credit-grant-logs/latest returns the newest credit_grant activity log or null', async () => {
    await insertActivityLog(d1State.db!, {
      id: 'log-old', garageId, actionType: 'credit_grant', actorUid: null, actorRole: null,
      timestamp: new Date('2026-11-01T10:00:00.000Z').getTime(), expireAt: null, createdAt: new Date('2026-11-01T10:00:00.000Z').getTime(),
      payload: { amount: 50 }
    });
    await insertActivityLog(d1State.db!, {
      id: 'log-new', garageId, actionType: 'credit_grant', actorUid: null, actorRole: null,
      timestamp: new Date('2026-11-02T10:00:00.000Z').getTime(), expireAt: null, createdAt: new Date('2026-11-02T10:00:00.000Z').getTime(),
      payload: { amount: 120 }
    });
    await insertActivityLog(d1State.db!, {
      id: 'log-other-action', garageId, actionType: 'vehicle_entry', actorUid: null, actorRole: null,
      timestamp: new Date('2026-11-03T10:00:00.000Z').getTime(), expireAt: null, createdAt: new Date('2026-11-03T10:00:00.000Z').getTime(),
      payload: {}
    });
    await insertActivityLog(d1State.db!, {
      id: 'log-other-garage', garageId: 'some-other-garage', actionType: 'credit_grant', actorUid: null, actorRole: null,
      timestamp: new Date('2026-11-04T10:00:00.000Z').getTime(), expireAt: null, createdAt: new Date('2026-11-04T10:00:00.000Z').getTime(),
      payload: { amount: 999 }
    });

    const res = await api.fetch(new Request(`http://localhost/api/garages/${garageId}/credit-grant-logs/latest`, {
      headers: { 'Authorization': 'Bearer valid-admin-token' }
    }), workerEnv);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.success).toBe(true);
    expect(body.data.log).toMatchObject({ id: 'log-new' });

    // Empty case: fresh D1
    d1State.db = createTestD1();
    await insertGarage(d1State.db!, { id: garageId, name: 'Worker Test Garage', createdAt: Date.now(), updatedAt: Date.now() });
    const emptyRes = await api.fetch(new Request(`http://localhost/api/garages/${garageId}/credit-grant-logs/latest`, {
      headers: { 'Authorization': 'Bearer valid-admin-token' }
    }), workerEnv);
    expect(emptyRes.status).toBe(200);
    expect(((await emptyRes.json()) as any).data.log).toBeNull();
  });
});
