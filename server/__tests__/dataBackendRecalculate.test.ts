/**
 * Phase 3 completion — recalculate-cars-inside (D1-only after Firebase erasure).
 *
 * Firebase erasure PR 2 batch 7 (2026-12-08): the fs leg was deleted;
 * the D1 leg is the only leg.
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

describe('Phase 3 completion — recalculate-cars-inside (D1-only)', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
  });

  it('recounts and heals both counter copies', async () => {
    const db = createTestD1();
    await seedD1(db);
    d1State.db = db;
    const res = await (await adminPost('/api/garages/recalculate-cars-inside', { garageId: 'g1' })).json();
    expect(res).toEqual({ success: true, count: 2 });
    const garage = await db.prepare('SELECT carsInside FROM garages WHERE id = ?').bind('g1').first();
    expect(Number((garage as any)?.carsInside)).toBe(2);
    const summary = await db.prepare('SELECT carsInside, schemaVersion FROM maintained_summary WHERE garageId = ? AND docId = ?')
      .bind('g1', 'current').first();
    expect(Number((summary as any)?.carsInside)).toBe(2);
    expect(Number((summary as any)?.schemaVersion)).toBe(1);
  });

  it('answers 404 for a missing garage', async () => {
    const db = createTestD1();
    await seedD1(db);
    d1State.db = db;
    const res = await (await adminPost('/api/garages/recalculate-cars-inside', { garageId: 'nope' })).json();
    expect(res).toEqual({ success: false, error: 'GARAGE_NOT_FOUND' });
  });

  it('refuses a garage mid-deletion', async () => {
    const db = createTestD1();
    await seedD1(db);
    d1State.db = db;
    const res = await (await adminPost('/api/garages/recalculate-cars-inside', { garageId: 'g-del' })).json();
    expect(res).toEqual({ success: false, error: 'GARAGE_DELETION_IN_PROGRESS' });
  });
});
