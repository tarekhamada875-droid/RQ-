/**
 * A4 (correctness phase, 2026-11-30) — garage deletion is a hard fence:
 *
 *   1. NOTHING writes during deletion: every mutating route that touches
 *      garage-owned data refuses with GARAGE_DELETION_IN_PROGRESS (409) while
 *      `isDeleting` is set on the garage doc. A write landing after the
 *      cleanup job swept its collection would recreate an orphan doc that
 *      nothing will ever clean up.
 *   2. The cleanup list itself covers every subcollection the Worker writes
 *      under garages/{id} — the original list missed maintained_summary and
 *      dashboard_summary (Firestore never auto-deletes subcollections).
 *
 * Route harness mirrors vehicleCheckInTwoDevices.integration.test.ts:
 * production-shaped session docs + explicit x-session-id (the shared virtual
 * session fixture is not used here).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MockFirestore, installDefaultWorkerTestSessionHeaders, mockAdminAuth } from './workerTestFirestore';
import { hashSessionId } from './auth/sessionMarkers';
import { GARAGE_SUBCOLLECTIONS } from './adapters/garageDeletionCleanupAdapter';
import { garageDocumentToCheckOutState } from './adapters/vehicleCheckOutAdapter';
import { decideVehicleCheckOut } from './domain/vehicleCheckOut';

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

const garageId = 'deletion-fence-garage';
const device = { token: `valid-garage-token-${garageId}`, uid: `garage-uid-${garageId}` };
const adminToken = 'valid-admin-token';

function cairoToday(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());
}

function seedSession(uid: string, sessionId: string, role: 'garage' | 'admin', entityId: string): void {
  mockDb.seed(`session_index/${hashSessionId(`${uid}:${sessionId}`)}`, {
    uid,
    sessionId,
    sessionHash: hashSessionId(sessionId),
    role,
    entityCollection: role === 'admin' ? 'admin_settings' : 'garages',
    entityId,
    ...(role === 'garage' ? { garageId: entityId } : {}),
    isActive: true,
    lastActive: new Date().toISOString()
  });
  const sessionsCollection = role === 'admin' ? 'admin_sessions' : 'garage_sessions';
  mockDb.seed(`${sessionsCollection}/${uid}/sessions/${sessionId}`, {
    uid,
    sessionId,
    role,
    entityId,
    ...(role === 'garage' ? { garageId: entityId } : {}),
    isActive: true,
    lastActive: new Date().toISOString()
  });
}

function seedDeletingGarageFixture() {
  const today = cairoToday();
  mockDb.seed(`garages/${garageId}`, {
    name: 'Doomed Garage',
    carsInside: 1,
    todayCount: 1,
    todayRevenue: 0,
    lastTransactionDate: today,
    billingModel: 'prepaid_credits',
    credits: 10,
    isDeleting: true
  });
  mockDb.seed(`garages/${garageId}/daily_stats/${today}`, { dateId: today, count: 1, limit: 0, revenue: 0 });
  mockDb.seed(`garages/${garageId}/vehicles/INSIDE1`, { status: 'inside', plate: 'INSIDE 1', plateRaw: 'INSIDE1', enteredByUid: device.uid, enteredByRole: 'garage', enteredByEntityId: garageId });
  mockDb.seed(`garages/${garageId}/subscribers/plate_x`, {
    plateNumber: 'SUB 1', plateNumberRaw: 'SUB1', startDate: '2026-01-01', endDate: '2099-12-31', status: 'active'
  });
  mockDb.seed('admin_settings/auth_pin', { isActive: true });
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

let testCounter = 0;

beforeEach(() => {
  mockDb.clear();
  seedDeletingGarageFixture();
  testCounter += 1;
  seedSession(device.uid, `sess-guard-garage-${testCounter}`, 'garage', garageId);
  seedSession('admin-uid', `sess-guard-admin-${testCounter}`, 'admin', 'auth_pin');
});

describe('A4 — cleanup list contract', () => {
  it('sweeps every subcollection the Worker writes under garages/{id}', () => {
    // The authoritative inventory of garage subcollection writers on main:
    // vehicles/subscribers/daily_stats (check-in/out, delete, subscribers),
    // events (recordDomainEventInTransaction), maintained_summary
    // (workerMaintenance deltas + grants), dashboard_summary (rebuild), and
    // the legacy daily_counts copy that old garages may still carry.
    expect(new Set(GARAGE_SUBCOLLECTIONS)).toEqual(new Set([
      'vehicles', 'subscribers', 'daily_counts', 'daily_stats', 'events',
      'maintained_summary', 'dashboard_summary'
    ]));
  });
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
    const before = new Map([...mockDb.records.entries()].map(([path, data]) => [path, structuredClone(data)]));
    await post('/api/vehicles/check-out', { garageId, vehicleId: 'INSIDE1', cost: 0 }, device.token, `sess-guard-garage-${testCounter}`);
    await post('/api/subscribers/add', { garageId, subscriberData: { plateNumber: 'SUB 3', startDate: '2026-01-01', endDate: '2099-12-31' } }, device.token, `sess-guard-garage-${testCounter}`);
    const after = new Map([...mockDb.records.entries()]);
    for (const [path, data] of after.entries()) {
      expect(JSON.stringify(data), `record ${path} changed during deletion`).toBe(JSON.stringify(before.get(path)));
    }
    expect(after.size).toBe(before.size);
  });
});
