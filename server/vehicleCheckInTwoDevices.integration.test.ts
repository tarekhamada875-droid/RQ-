/**
 * C3 (multi-device plan) — regression proof for the new product behavior:
 * one PIN may be live on several devices, and those devices hit the same
 * garage's money path at the same time.
 *
 * What must hold (master plan C3, owner decision 2026-11-29):
 *   1. Two devices of the same garage check in DIFFERENT plates
 *      simultaneously → both succeed, and every counter copy (garage doc,
 *      daily_stats, maintained summaries) lands exactly +2 — never a lost
 *      or double increment.
 *   2. Two devices racing the SAME plate simultaneously → exactly one
 *      check-in wins, the loser gets 409, and no counter moves twice.
 *   3. A doubled request carrying the same idempotency key writes once and
 *      serves the cached result.
 *
 * The session-side half of C3 (two logins with the same PIN both stay live;
 * logout and manual-kick behavior) is already covered by
 * src/__tests__/workerSessionRoutes.test.ts — the C2-a/C2-b suites.
 *
 * Auth is wired with real production-shaped session documents (session_index
 * + per-device session docs), NOT the virtual-session test fixture from
 * workerTestFirestore.ts: that fixture shadows the garage entity doc with a stale
 * virtual snapshot, which would mask the very transaction serialization this
 * suite proves. MockFirestore itself serializes transactions through its
 * internal queue, modeling the outcome Firestore's optimistic concurrency
 * guarantees for contending transactions: the loser re-reads AFTER the
 * winner's writes are visible, so a read-modify-write counter inside the
 * transaction can never settle on a stale base.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MockFirestore, installDefaultWorkerTestSessionHeaders, mockAdminAuth } from './workerTestFirestore';
import { hashSessionId } from './auth/sessionMarkers';

const mockDb = new MockFirestore();

vi.mock('./firebaseAdmin', () => ({
  get adminDb() {
    return mockDb;
  },
  adminAuth: mockAdminAuth,
  firebaseConfig: {},
  initializeFirebaseAdmin: () => {},
  isFirebaseAdminInitialized: () => true,
  FieldValue: { increment: (v: number) => ({ __op: 'increment', value: v }) },
}));

import { api } from './api';

installDefaultWorkerTestSessionHeaders(api as any, mockDb);

const garageId = 'two-devices-one-pin-garage';

// Two devices of the SAME garage (one garage owner PIN, two live sessions):
// distinct uids, same garageId — exactly what C2-a made legal.
const deviceA = { token: `valid-garage-relogin-token-${garageId}`, uid: `garage-relogin-uid-${garageId}` };
const deviceB = { token: `valid-garage-token-${garageId}`, uid: `garage-uid-${garageId}` };

function cairoToday(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());
}

function seedActiveDeviceSession(device: { uid: string }, sessionId: string): void {
  mockDb.seed(`session_index/${hashSessionId(`${device.uid}:${sessionId}`)}`, {
    uid: device.uid,
    sessionId,
    sessionHash: hashSessionId(sessionId),
    role: 'garage',
    entityCollection: 'garages',
    entityId: garageId,
    garageId,
    isActive: true,
    lastActive: new Date().toISOString()
  });
  mockDb.seed(`garage_sessions/${device.uid}/sessions/${sessionId}`, {
    uid: device.uid,
    sessionId,
    role: 'garage',
    entityId: garageId,
    garageId,
    isActive: true,
    lastActive: new Date().toISOString()
  });
}

function seedGarageFixture() {
  const today = cairoToday();
  mockDb.seed(`garages/${garageId}`, {
    name: 'Two Devices Garage',
    carsInside: 0,
    todayCount: 0,
    todayRevenue: 0,
    lastTransactionDate: today,
    dailyCapacity: 20,
    billingModel: 'subscription'
  });
  mockDb.seed(`garages/${garageId}/daily_stats/${today}`, { dateId: today, count: 0, limit: 0, revenue: 0 });
}

async function checkIn(device: { token: string; uid: string }, sessionId: string, body: Record<string, unknown>) {
  return api.fetch(new Request('http://localhost/api/vehicles/check-in', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${device.token}`,
      'x-session-id': sessionId
    },
    body: JSON.stringify(body)
  }));
}

let testCounter = 0;

beforeEach(() => {
  mockDb.clear();
  seedGarageFixture();
  testCounter += 1;
  // Unique session ids per test keep the worker's module-level session cache
  // from carrying resolution results across test cases.
  seedActiveDeviceSession(deviceA, `sess-device-a-${testCounter}`);
  seedActiveDeviceSession(deviceB, `sess-device-b-${testCounter}`);
});

describe('C3 — two devices, one garage: concurrent check-ins serialize cleanly', () => {
  it('two devices checking in different plates simultaneously both succeed and every counter lands exactly +2', async () => {
    const [resA, resB] = await Promise.all([
      checkIn(deviceA, `sess-device-a-${testCounter}`, { garageId, plateNumber: 'ABC 123', type: 'hourly' }),
      checkIn(deviceB, `sess-device-b-${testCounter}`, { garageId, plateNumber: 'XYZ 789', type: 'hourly' })
    ]);
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    const bodyA = await resA.json() as any;
    const bodyB = await resB.json() as any;
    expect(bodyA.success).toBe(true);
    expect(bodyB.success).toBe(true);

    const today = cairoToday();
    const garage = mockDb.records.get(`garages/${garageId}`);
    expect(garage.carsInside).toBe(2);
    expect(garage.todayCount).toBe(2);

    const daily = mockDb.records.get(`garages/${garageId}/daily_stats/${today}`);
    expect(daily.count).toBe(2);

    // The maintained count copies moved in lock-step with the source of truth.
    expect(mockDb.records.get(`garages/${garageId}/maintained_summary/current`).carsInside).toBe(2);
    expect(mockDb.records.get(`garages/${garageId}/maintained_summary/daily_${today}`).todayEntries).toBe(2);

    // Both vehicles are inside, each attributed to its own device session.
    const vehicleA = mockDb.records.get(`garages/${garageId}/vehicles/ABC123`);
    const vehicleB = mockDb.records.get(`garages/${garageId}/vehicles/XYZ789`);
    expect(vehicleA.status).toBe('inside');
    expect(vehicleB.status).toBe('inside');
    expect(new Set([vehicleA.enteredByUid, vehicleB.enteredByUid]))
      .toEqual(new Set([deviceA.uid, deviceB.uid]));
  });

  it('two devices racing the same plate get exactly one check-in — the loser gets 409 and no counter moves twice', async () => {
    const samePlate = { garageId, plateNumber: 'DUP 111', type: 'hourly' };
    const [resA, resB] = await Promise.all([
      checkIn(deviceA, `sess-device-a-${testCounter}`, samePlate),
      checkIn(deviceB, `sess-device-b-${testCounter}`, samePlate)
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const winnerBody = await (resA.status === 200 ? resA : resB).json() as any;
    const loserBody = await (resA.status === 200 ? resB : resA).json() as any;
    expect(winnerBody.success).toBe(true);
    expect(loserBody.success).toBe(false);

    const garage = mockDb.records.get(`garages/${garageId}`);
    expect(garage.carsInside).toBe(1);
    expect(garage.todayCount).toBe(1);

    const today = cairoToday();
    const daily = mockDb.records.get(`garages/${garageId}/daily_stats/${today}`);
    expect(daily.count).toBe(1);
    expect(mockDb.records.get(`garages/${garageId}/maintained_summary/current`).carsInside).toBe(1);
    expect(mockDb.records.get(`garages/${garageId}/maintained_summary/daily_${today}`).todayEntries).toBe(1);
    expect(mockDb.records.get(`garages/${garageId}/vehicles/DUP111`).status).toBe('inside');
  });

  it('a doubled request with the same idempotency key writes the counters once and serves the cached result', async () => {
    const retryBody = {
      garageId,
      plateNumber: 'IDEM 222',
      type: 'hourly',
      idempotencyKey: 'same-device-retry-key'
    };
    const [resA, resB] = await Promise.all([
      checkIn(deviceA, `sess-device-a-${testCounter}`, retryBody),
      checkIn(deviceA, `sess-device-a-${testCounter}`, retryBody)
    ]);
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    const bodyA = await resA.json() as any;
    const bodyB = await resB.json() as any;
    expect(bodyA.success).toBe(true);
    expect(bodyB.success).toBe(true);

    const garage = mockDb.records.get(`garages/${garageId}`);
    expect(garage.carsInside).toBe(1);
    expect(garage.todayCount).toBe(1);

    const today = cairoToday();
    const daily = mockDb.records.get(`garages/${garageId}/daily_stats/${today}`);
    expect(daily.count).toBe(1);
    expect(mockDb.records.get(`garages/${garageId}/maintained_summary/current`).carsInside).toBe(1);

    // The movement diary is retired (owner decision 2026-11-30, D5):
    // check-in writes no events at all now, and the retry must not write
    // any either — the counters above are the sole record of the entry.
    const eventPaths = [...mockDb.records.keys()].filter((path) => path.startsWith(`garages/${garageId}/events/`));
    expect(eventPaths).toHaveLength(0);
  });
});
