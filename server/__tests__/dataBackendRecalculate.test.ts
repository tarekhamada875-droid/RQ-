/**
 * Phase 3 completion — dual-backend parity for POST
 * /api/garages/recalculate-cars-inside (creditGrantRoutes/recalculate.ts,
 * the A3 healer): recount inside vehicles and heal both counter copies.
 */
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MockFirestore, mockAdminAuth, installDefaultWorkerTestSessionHeaders } from '../workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../workerTestD1';
import { createTestD1 } from '../db/testD1';
import { insertGarage } from '../db/repos/garages';
import { upsertVehicle } from '../db/repos/vehicles';

const mockDb = new MockFirestore();

vi.mock('../../server/firebaseAdmin', () => ({
  get adminDb() {
    return mockDb;
  },
  adminAuth: mockAdminAuth,
  firebaseConfig: {},
  initializeFirebaseAdmin: () => {},
  isFirebaseAdminInitialized: () => true,
  FieldValue: { increment: (v: number) => ({ __op: 'increment', value: v }), delete: () => ({ __op: 'delete' }) },
}));

import { api } from '../api';
const d1State: D1BackendTestState = { db: null };
installDefaultWorkerTestSessionHeaders(api as any, mockDb, d1State);
installD1BackendEnv(api as any, d1State);

const workerEnv = { BACKEND_OPERATOR_TOKEN: 'test-operator-token-32-chars-long!!' };

const adminPost = (path: string, body: unknown) => api.fetch(new Request(`http://localhost${path}`, {
  method: 'POST',
  headers: { Authorization: 'Bearer valid-admin-token', 'content-type': 'application/json' },
  body: JSON.stringify(body)
}), workerEnv);

const T0 = new Date('2026-12-01T10:00:00.000Z').getTime();

const GARAGE_COLUMN_DEFAULTS: Record<string, unknown> = {
  name: null, nameKey: null, phone: null, hourlyRate: null, overnightRate: null,
  billingModel: null, status: null,
  hasMonthlySubscribers: false, isTrial: false,
  dailyCapacity: null, credits: null, carsInside: null, carsInsideCount: null,
  todayCount: null, todayRevenue: null, totalRevenue: null, totalAdminRevenue: null,
  totalVehiclesOut: null, totalGaragesReferredCount: null,
  isLocked: null, lockReason: null, isSuspended: null, isMaintenanceMode: null,
  maintenanceMessage: null, assignedDelegateId: null, checkInSound: null, checkOutSound: null,
  ownerName: null, shimmerColor: null,
  createdByDelegateId: null, createdByDelegateName: null,
  referrerId: null, referrerName: null, referredByGarageId: null, referredByGarageName: null,
  creditRateOverride: null, balanceExpiry: null, lastTransactionDate: null,
  lastRateChangeDate: null, lastCreditGrantAt: null, firstPaidCreditGrantAt: null,
  firstQualifyingGrantAt: null, lastCommissionGrantAt: null,
  deletionStartedAt: null, deletionStartedBy: null, isDeleting: null, currentSessionId: null
};

const GARAGES = [
  { id: 'g1', name: 'جراج صحيح' },
  { id: 'g-del', name: 'جراج يحذف' }
];

function seedFirestoreGarages() {
  for (const g of GARAGES) {
    mockDb.seed(`garages/${g.id}`, {
      ...GARAGE_COLUMN_DEFAULTS,
      name: g.name,
      status: 'active',
      ...(g.id === 'g-del' ? { isDeleting: true } : {}),
      createdAt: new Date(T0),
      updatedAt: new Date(T0)
    });
  }
  mockDb.seed('garages/g1/vehicles/v1', { plateNumber: 'abc', status: 'inside', createdAt: new Date(T0) });
  mockDb.seed('garages/g1/vehicles/v2', { plateNumber: 'abd', status: 'inside', createdAt: new Date(T0) });
  mockDb.seed('garages/g1/vehicles/v3', { plateNumber: 'abe', status: 'outside', createdAt: new Date(T0) });
  // Drifted copies the healer must overwrite.
  mockDb.seed('garages/g1', { ...mockDb.getDocument('garages/g1'), carsInside: 99 });
  mockDb.seed('garages/g1/maintained_summary/current', { garageId: 'g1', carsInside: 77, updatedAt: new Date(T0) });
}

async function seedD1(db: NonNullable<D1BackendTestState['db']>) {
  await insertGarage(db, { id: 'g1', name: 'جراج صحيح', status: 'active', createdAt: T0, updatedAt: T0 });
  await db.prepare('UPDATE garages SET carsInside = 99 WHERE id = ?').bind('g1').run();
  await insertGarage(db, { id: 'g-del', name: 'جراج يحذف', status: 'active', createdAt: T0, updatedAt: T0 });
  await db.prepare('UPDATE garages SET isDeleting = 1 WHERE id = ?').bind('g-del').run();
  await upsertVehicle(db, 'g1', 'v1', { plateNumber: 'abc', status: 'inside', entryTime: T0 });
  await upsertVehicle(db, 'g1', 'v2', { plateNumber: 'abd', status: 'inside', entryTime: T0 });
  await upsertVehicle(db, 'g1', 'v3', { plateNumber: 'abe', status: 'outside', entryTime: T0, exitTime: T0 });
  await db.prepare('INSERT INTO maintained_summary (garageId, docId, carsInside, updatedAt) VALUES (?, ?, ?, ?)')
    .bind('g1', 'current', 77, T0).run();
}

describe('Phase 3 completion — dual-backend recalculate-cars-inside parity', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
  });

  it('recounts and heals both counter copies identically', async () => {
    seedFirestoreGarages();
    const fsRes = await (await adminPost('/api/garages/recalculate-cars-inside', { garageId: 'g1' })).json();
    expect(fsRes).toEqual({ success: true, count: 2 });
    expect(mockDb.getDocument('garages/g1').carsInside).toBe(2);
    expect(mockDb.getDocument('garages/g1/maintained_summary/current').carsInside).toBe(2);

    const db = createTestD1();
    await seedD1(db);
    d1State.db = db;
    const d1Res = await (await adminPost('/api/garages/recalculate-cars-inside', { garageId: 'g1' })).json();
    expect(d1Res).toEqual(fsRes);
    const d1Garage = await db.prepare('SELECT carsInside FROM garages WHERE id = ?').bind('g1').first();
    expect(Number((d1Garage as any)?.carsInside)).toBe(2);
    const d1Summary = await db.prepare('SELECT carsInside, schemaVersion FROM maintained_summary WHERE garageId = ? AND docId = ?')
      .bind('g1', 'current').first();
    expect(Number((d1Summary as any)?.carsInside)).toBe(2);
    expect(Number((d1Summary as any)?.schemaVersion)).toBe(1);
  });

  it('answers 404 for a missing garage identically', async () => {
    seedFirestoreGarages();
    const fsRes = await (await adminPost('/api/garages/recalculate-cars-inside', { garageId: 'nope' })).json();

    const db = createTestD1();
    await seedD1(db);
    d1State.db = db;
    const d1Res = await (await adminPost('/api/garages/recalculate-cars-inside', { garageId: 'nope' })).json();

    expect(fsRes).toEqual({ success: false, error: 'GARAGE_NOT_FOUND' });
    expect(d1Res).toEqual(fsRes);
  });

  it('refuses a garage mid-deletion identically', async () => {
    seedFirestoreGarages();
    const fsRes = await (await adminPost('/api/garages/recalculate-cars-inside', { garageId: 'g-del' })).json();

    const db = createTestD1();
    await seedD1(db);
    d1State.db = db;
    const d1Res = await (await adminPost('/api/garages/recalculate-cars-inside', { garageId: 'g-del' })).json();

    expect(fsRes).toEqual({ success: false, error: 'GARAGE_DELETION_IN_PROGRESS' });
    expect(d1Res).toEqual(fsRes);
  });
});
