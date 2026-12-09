/**
 * A4 (correctness phase, 2026-11-30) — garage deletion is a hard fence:
 *
 *   1. NOTHING writes during deletion: every mutating route that touches
 *      garage-owned data refuses with GARAGE_DELETION_IN_PROGRESS (409) while
 *      `isDeleting` is set on the garage row. A write landing after the
 *      cleanup job swept its tables would recreate an orphan row that
 *      nothing will ever clean up.
 *
 * Firebase erasure PR 2 batch 3 (2026-12-08): the Firestore fallback was
 * deleted from the vehicle routes, so the fence scenarios run on D1 — the
 * only backend. Sessions are seeded as real D1 rows and addressed with an
 * explicit x-session-id.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MockFirestore, installDefaultWorkerTestSessionHeaders, mockAdminAuth } from './workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from './workerTestD1';
import { createTestD1 } from './db/testD1';
import { upsertSession, upsertSessionIndex } from './db/repos/sessions';
import { hashSessionId } from './auth/sessionMarkers';
import { garageDocumentToCheckOutState } from './adapters/vehicleCheckOutAdapter';
import { decideVehicleCheckOut } from './domain/vehicleCheckOut';

const mockDb = new MockFirestore();
const d1State: D1BackendTestState = { db: null };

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

installDefaultWorkerTestSessionHeaders(api as any, mockDb, d1State);
installD1BackendEnv(api, d1State);

const garageId = 'deletion-fence-garage';
const device = { token: `valid-garage-token-${garageId}`, uid: `garage-uid-${garageId}` };
const adminToken = 'valid-admin-token';

function cairoToday(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());
}

async function seedSession(db: NonNullable<D1BackendTestState['db']>, uid: string, sessionId: string, role: 'garage' | 'admin', entityId: string): Promise<void> {
  const now = Date.now();
  await upsertSession(db, {
    role,
    uid,
    sessionId,
    entityId,
    garageId: role === 'garage' ? entityId : null,
    isActive: true,
    lastActive: now,
    createdAt: now,
    updatedAt: now
  });
  await upsertSessionIndex(db, {
    id: hashSessionId(`${uid}:${sessionId}`),
    uid,
    sessionHash: hashSessionId(sessionId),
    role,
    entityCollection: role === 'admin' ? 'admin_settings' : 'garages',
    entityId,
    garageId: role === 'garage' ? entityId : null,
    isActive: true,
    lastActive: now,
    updatedAt: now
  });
}

async function seedDeletingGarageFixture(db: NonNullable<D1BackendTestState['db']>): Promise<void> {
  await db.prepare('DELETE FROM garages WHERE id = ?').bind(garageId).run();
  await db.prepare(
    `INSERT INTO garages (id, name, billingModel, credits, carsInside, todayCount, todayRevenue, isDeleting, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`
  ).bind(garageId, 'Doomed Garage', 'prepaid_credits', 10, 1, 1, 0, Date.now()).run();
  await db.prepare(
    `INSERT INTO vehicles (garageId, id, plateNumber, plateNumberRaw, status, type, entryTime, enteredByUid, enteredByEntityId, enteredByRole)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(garageId, 'INSIDE1', 'INSIDE 1', 'INSIDE1', 'inside', 'hourly', Date.now(), device.uid, garageId, 'garage').run();
  await db.prepare(
    'INSERT INTO subscribers (garageId, id, plateNumber, plateNumberRaw, startDate, endDate, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).bind(garageId, 'plate_x', 'SUB 1', 'SUB1', '2026-01-01', '2099-12-31', Date.now()).run();
  await db.prepare('INSERT OR IGNORE INTO admin_settings (id, updatedAt) VALUES (?, ?)').bind('auth_pin', Date.now()).run();
}

function post(path: string, body: Record<string, unknown>, token: string, sessionId?: string) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`
  };
  if (sessionId) headers['x-session-id'] = sessionId;
  return api.fetch(new Request(`http://localhost${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body)
  }));
}

async function expectDeletionConflict(responseOrPromise: Response | Promise<Response>, label: string): Promise<void> {
  const res = await responseOrPromise;
  const body = await res.json() as any;
  expect(res.status, `${label}: expected 409`).toBe(409);
  expect(body.success, `${label}: expected success=false`).toBe(false);
}

async function fenceSnapshot(db: NonNullable<D1BackendTestState['db']>): Promise<string> {
  const garage = await db.prepare('SELECT * FROM garages WHERE id = ?').bind(garageId).first();
  const counts: Record<string, number> = {};
  for (const table of ['vehicles', 'subscribers', 'activity_logs', 'events', 'credit_ledger']) {
    const row = await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first();
    counts[table] = Number(row?.n ?? 0);
  }
  return JSON.stringify({ garage, counts });
}

let testCounter = 0;

beforeEach(async () => {
  d1State.db = createTestD1();
  mockDb.clear();
  await seedDeletingGarageFixture(d1State.db);
  testCounter += 1;
  await seedSession(d1State.db, device.uid, `sess-guard-garage-${testCounter}`, 'garage', garageId);
  await seedSession(d1State.db, 'admin-uid', `sess-guard-admin-${testCounter}`, 'admin', 'auth_pin');
});

describe('A4 — the deletion fence holds on every mutating route', () => {
  it('refuses check-out with GARAGE_DELETION_IN_PROGRESS via the domain decision', () => {
    const state = garageDocumentToCheckOutState({ isDeleting: true, lastTransactionDate: cairoToday() });
    expect(decideVehicleCheckOut({ today: cairoToday(), cost: 0 }, state, { exists: true, status: 'inside' }))
      .toEqual({ ok: false, error: 'GARAGE_DELETION_IN_PROGRESS' });
    // A garage without the flag keeps working exactly as before.
    const clean = garageDocumentToCheckOutState({ lastTransactionDate: cairoToday() });
    expect(decideVehicleCheckOut({ today: cairoToday(), cost: 0 }, clean, { exists: true, status: 'inside' }).ok).toBe(true);
  });

  it('refuses check-in and check-out (vehicle routes)', async () => {
    await expectDeletionConflict(
      post('/api/vehicles/check-in', { garageId, plateNumber: 'NEW 1' }, device.token, `sess-guard-garage-${testCounter}`),
      'check-in'
    );
    await expectDeletionConflict(
      post('/api/vehicles/check-out', { garageId, vehicleId: 'INSIDE1', cost: 0 }, device.token, `sess-guard-garage-${testCounter}`),
      'check-out'
    );
  });

  it('refuses vehicle delete (correction)', async () => {
    await expectDeletionConflict(
      post('/api/vehicles/delete', { garageId, vehicleId: 'INSIDE1' }, device.token, `sess-guard-garage-${testCounter}`),
      'vehicle delete'
    );
  });

  it('refuses subscriber add, renew, update and delete', async () => {
    const subscriberBody = {
      garageId,
      subscriberData: { plateNumber: 'SUB 2', startDate: '2026-01-01', endDate: '2099-12-31' }
    };
    await expectDeletionConflict(
      post('/api/subscribers/add', subscriberBody, device.token, `sess-guard-garage-${testCounter}`),
      'subscriber add'
    );
    await expectDeletionConflict(
      post('/api/subscribers/renew', { garageId, subscriberId: 'plate_x', newDates: { startDate: '2026-01-01', endDate: '2099-12-31' } }, device.token, `sess-guard-garage-${testCounter}`),
      'subscriber renew'
    );
    await expectDeletionConflict(
      post('/api/subscribers/update', { garageId, subscriberId: 'plate_x', subscriberData: { status: 'expired' } }, device.token, `sess-guard-garage-${testCounter}`),
      'subscriber update'
    );
    await expectDeletionConflict(
      post('/api/subscribers/delete', { garageId, subscriberId: 'plate_x' }, device.token, `sess-guard-garage-${testCounter}`),
      'subscriber delete'
    );
  });

  it('refuses credit grants and credit corrections (admin)', async () => {
    await expectDeletionConflict(
      post(`/api/garages/${garageId}/credit-grants`, {
        amount: 10, paymentAmountEgp: 500, paymentConfirmed: true, reason: 'test', idempotencyKey: 'grant-key-a4'
      }, adminToken, `sess-guard-admin-${testCounter}`),
      'credit grant'
    );
    await expectDeletionConflict(
      post(`/api/garages/${garageId}/credit-corrections`, { amount: 1, reason: 'test', idempotencyKey: 'correction-key-a4' }, adminToken, `sess-guard-admin-${testCounter}`),
      'credit correction'
    );
  });

  it('refuses garage update and recalculate (admin)', async () => {
    await expectDeletionConflict(
      post('/api/garages/update', { id: garageId, name: 'Renamed During Deletion' }, adminToken, `sess-guard-admin-${testCounter}`),
      'garage update'
    );
    // Owner decision 2026-11-30 (D5 diary retirement): rebuild-projections
    // retired with the events diary — recalculate-cars-inside is the
    // surviving maintenance write and must keep honoring the fence.
    await expectDeletionConflict(
      post('/api/garages/recalculate-cars-inside', { garageId }, adminToken, `sess-guard-admin-${testCounter}`),
      'recalculate-cars-inside'
    );
  });

  it('writes nothing while the fence holds', async () => {
    const db = d1State.db as NonNullable<D1BackendTestState['db']>;
    const before = await fenceSnapshot(db);
    await post('/api/vehicles/check-out', { garageId, vehicleId: 'INSIDE1', cost: 0 }, device.token, `sess-guard-garage-${testCounter}`);
    await post('/api/subscribers/add', { garageId, subscriberData: { plateNumber: 'SUB 3', startDate: '2026-01-01', endDate: '2099-12-31' } }, device.token, `sess-guard-garage-${testCounter}`);
    expect(await fenceSnapshot(db)).toBe(before);
  });
});
