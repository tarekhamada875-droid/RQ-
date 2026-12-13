/**
 * Check-out tail-write batch — the write-door contract for the batched
 * check-out: the idempotency claim and read-validate-decide guards run
 * upstream unchanged, then the six tail writes (vehicle removal, garage
 * counters, daily_stats, maintained-summary current + daily upserts,
 * idempotency result) commit as ONE atomic D1 batch. Pins that a batched
 * checkout lands every effect the sequential door used to produce, and
 * that a retried intent stays a cached duplicate (no double-counting).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { MockFirestore, installDefaultWorkerTestSessionHeaders } from './workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from './workerTestD1';
import { createTestD1 } from './db/testD1';
import { upsertSession, upsertSessionIndex } from './db/repos/sessions';
import { hashSessionId } from './auth/sessionMarkers';
import { idempotencyRecordId } from './db/repos/idempotency';
import { getCairoDateKey } from './projections';

const mockDb = new MockFirestore();
const d1State: D1BackendTestState = { db: null };

import { api } from './api';
installDefaultWorkerTestSessionHeaders(api as any, mockDb, d1State);
installD1BackendEnv(api as any, d1State);

const garageId = 'batch-checkout-garage';
const device = { token: `valid-garage-token-${garageId}`, uid: `garage-uid-${garageId}` };
const sessionId = `test-active-garage-${garageId}`;
const entryTime = Date.now() - 90 * 60 * 1000;

async function seedSession(db: NonNullable<D1BackendTestState['db']>): Promise<void> {
  const now = Date.now();
  await upsertSession(db, {
    role: 'garage',
    uid: device.uid,
    sessionId,
    entityId: garageId,
    garageId,
    isActive: true,
    lastActive: now,
    createdAt: now,
    updatedAt: now
  });
  await upsertSessionIndex(db, {
    id: hashSessionId(`${device.uid}:${sessionId}`),
    uid: device.uid,
    sessionHash: hashSessionId(sessionId),
    role: 'garage',
    entityCollection: 'garages',
    entityId: garageId,
    garageId,
    isActive: true,
    lastActive: now,
    updatedAt: now
  });
}

async function seedFixture(db: NonNullable<D1BackendTestState['db']>): Promise<void> {
  const now = Date.now();
  await db.prepare(
    `INSERT INTO garages (id, name, billingModel, credits, hourlyRate, carsInside, todayCount, todayRevenue, updatedAt)
     VALUES (?, ?, 'prepaid_credits', 10, 10, 1, 1, 0, ?)`
  ).bind(garageId, 'Batch Garage', now).run();
  await db.prepare(
    `INSERT INTO vehicles (garageId, id, plateNumber, plateNumberRaw, status, type, entryTime, enteredByUid, enteredByEntityId, enteredByRole)
     VALUES (?, ?, ?, ?, 'inside', 'hourly', ?, ?, ?, 'garage')`
  ).bind(garageId, 'INSIDE1', 'INSIDE 1', 'INSIDE1', entryTime, device.uid, garageId).run();
  await db.prepare(
    `INSERT INTO maintained_summary (garageId, docId, schemaVersion, garageIdValue, carsInside, updatedAt)
     VALUES (?, 'current', 1, ?, 1, ?)`
  ).bind(garageId, garageId, now).run();
  await seedSession(db);
}

const post = (idempotencyKey: string) => api.fetch(new Request('http://localhost/api/vehicles/check-out', {
  method: 'POST',
  headers: { Authorization: `Bearer ${device.token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ garageId, vehicleId: 'INSIDE1', idempotencyKey })
}), { BACKEND_OPERATOR_TOKEN: 'test-operator-token-32-chars-long!!' });

describe('check-out tail-write batch (one atomic D1 batch)', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
  });

  it('commits every tail effect and serves the retry from the cached result', async () => {
    const db = createTestD1();
    await seedFixture(db);
    d1State.db = db;

    const res = await post('batch-key-1');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.cost).toBe(20);

    const today = getCairoDateKey(new Date());

    const vehicle = await db.prepare('SELECT id FROM vehicles WHERE garageId = ? AND id = ?').bind(garageId, 'INSIDE1').first();
    expect(vehicle).toBeNull();

    const garage = await db.prepare('SELECT carsInside, todayRevenue, totalRevenue, totalVehiclesOut, lastTransactionDate FROM garages WHERE id = ?').bind(garageId).first();
    expect(garage).toMatchObject({ carsInside: 0, todayRevenue: 20, totalRevenue: 20, totalVehiclesOut: 1 });
    expect(String(garage?.lastTransactionDate)).toBe(today);

    const stats = await db.prepare('SELECT revenue, reportJson FROM daily_stats WHERE garageId = ? AND dateId = ?').bind(garageId, today).first();
    expect(Number(stats?.revenue)).toBe(20);
    expect(JSON.parse(String(stats?.reportJson))).toMatchObject({ grossRevenue: 20, hourlyExited: 1, totalExited: 1 });

    const maintainedCurrent = await db.prepare("SELECT carsInside FROM maintained_summary WHERE garageId = ? AND docId = 'current'").bind(garageId).first();
    expect(Number(maintainedCurrent?.carsInside)).toBe(0);

    const maintainedDaily = await db.prepare('SELECT todayExits, todayRevenue FROM maintained_summary WHERE garageId = ? AND docId = ?').bind(garageId, `daily_${today}`).first();
    expect(maintainedDaily).toMatchObject({ todayExits: 1, todayRevenue: 20 });

    const idempotencyId = idempotencyRecordId('batch-key-1', '/api/vehicles/check-out', device.uid);
    const idempotency = await db.prepare('SELECT resultJson FROM idempotency_records WHERE id = ?').bind(idempotencyId).first();
    expect(idempotency).not.toBeNull();

    const retry = await post('batch-key-1');
    expect(retry.status).toBe(200);
    const retryBody = await retry.json();
    expect(retryBody).toMatchObject({ success: true, data: { cost: 20 } });

    const garageAfterRetry = await db.prepare('SELECT totalVehiclesOut, todayRevenue FROM garages WHERE id = ?').bind(garageId).first();
    expect(garageAfterRetry).toMatchObject({ totalVehiclesOut: 1, todayRevenue: 20 });
  });
});
