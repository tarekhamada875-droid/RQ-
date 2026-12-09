/**
 * Phase 3 PR 6 — dual-backend parity for the read-only admin doors.
 *
 * The same scenario is seeded against Firestore (MockFirestore) and D1
 * (TestD1), then the same requests run through the same app instance with
 * only DATA_BACKEND/DB differing. The response JSON must be identical —
 * the existing route tests encode the owner's contract; these tests pin
 * the D1 port to the same bytes.
 */
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MockFirestore, mockAdminAuth, installDefaultWorkerTestSessionHeaders } from '../workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../workerTestD1';
import { createTestD1 } from '../db/testD1';
import { insertDelegate } from '../db/repos/delegates';
import { insertGarage, updateGarageFields } from '../db/repos/garages';
import { insertLedgerEntry } from '../db/repos/creditLedger';
import { insertAdminSummary } from '../db/repos/adminSummary';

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

import { api } from '../api';
const d1State: D1BackendTestState = { db: null };
installDefaultWorkerTestSessionHeaders(api as any, mockDb, d1State);
installD1BackendEnv(api as any, d1State);

const workerEnv = { BACKEND_OPERATOR_TOKEN: 'test-operator-token-32-chars-long!!' };
const adminGet = (path: string) => api.fetch(new Request(`http://localhost${path}`, {
  headers: { Authorization: 'Bearer valid-admin-token' }
}), workerEnv);

const T0 = new Date('2026-12-01T10:00:00.000Z').getTime();

/** Opaque page cursors embed a TTL — compare their decoded payload, not their bytes. */
function decodeCursorPayload(cursor: string): any {
  const padded = cursor.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - cursor.length % 4) % 4);
  return JSON.parse(atob(padded));
}

interface DelegateSeed {
  id: string;
  name: string;
  phone: string;
  status: string;
  createdAt: number;
  note: string;
  pinHash?: string;
  activeSessionIds?: string[];
}

const DELEGATE_SEEDS: DelegateSeed[] = [
  { id: 'del-1', name: ' delegate newest ', phone: '01000000001', status: 'active', createdAt: T0 + 4000, note: 'newest', pinHash: 'secret-hash-1' },
  { id: 'del-2', name: 'delegate two', phone: '01000000002', status: 'active', createdAt: T0 + 3000, note: 'two', activeSessionIds: ['s1', 's2'] },
  { id: 'del-3', name: 'delegate three', phone: '01000000003', status: 'suspended', createdAt: T0 + 2000, note: 'three' },
  { id: 'del-4', name: 'delegate four', phone: '01000000004', status: 'active', createdAt: T0 + 1000, note: 'four' },
  { id: 'del-5', name: 'delegate oldest', phone: '01000000005', status: 'active', createdAt: T0, note: 'oldest' }
];

async function seedD1Delegates(db: NonNullable<D1BackendTestState['db']>) {
  for (const d of DELEGATE_SEEDS) {
    await insertDelegate(db, {
      id: d.id,
      name: d.name,
      phone: d.phone,
      status: d.status,
      createdAt: d.createdAt,
      updatedAt: d.createdAt,
      activeSessionIds: d.activeSessionIds ?? null,
      extra: { note: d.note, ...(d.pinHash ? { pinHash: d.pinHash } : {}) }
    });
  }
}

async function seedD1Income(db: NonNullable<D1BackendTestState['db']>) {
  await insertGarage(db, { id: 'g1', name: 'Garage One' });
  await insertGarage(db, { id: 'g2', name: 'Garage Two' });
  await insertGarage(db, { id: 'g3', name: 'Garage Three' });
  await updateGarageFields(db, 'g1', { totalAdminRevenue: 100 });
  await updateGarageFields(db, 'g2', { totalAdminRevenue: 250 });
  await insertAdminSummary(db, { totalAdminRevenue: 200, totalGarages: 3 });

  await insertLedgerEntry(db, {
    id: 'lg-1', garageId: 'g1', garageName: 'Garage One', kind: 'paid_grant',
    amount: 10, balanceBefore: 0, balanceAfter: 10, occurredAt: '2026-12-01T10:00:00.000Z',
    reason: 'credit_grant', source: 'request-approval', paymentConfirmed: true, paymentAmountEgp: 10
  });
  await insertLedgerEntry(db, {
    id: 'lg-2', garageId: 'g2', garageName: null, kind: 'paid_grant',
    amount: 5, balanceBefore: 0, balanceAfter: 5, occurredAt: '2026-12-02T10:00:00.000Z',
    reason: 'credit_grant', source: 'request-approval', paymentConfirmed: true, paymentAmountEgp: 5
  });
  await insertLedgerEntry(db, {
    id: 'lg-3', garageId: 'g1', garageName: 'Garage One', kind: 'paid_grant',
    amount: 2, balanceBefore: 0, balanceAfter: 2, occurredAt: '2026-12-03T10:00:00.000Z',
    reason: 'credit_grant', source: 'request-approval', paymentConfirmed: true, paymentAmountEgp: 2
  });
  await insertLedgerEntry(db, {
    id: 'lg-4', garageId: 'g1', garageName: 'Garage One', kind: 'debit',
    amount: 1, balanceBefore: 2, balanceAfter: 1, occurredAt: '2026-12-03T11:00:00.000Z',
    reason: 'regular_vehicle_entry', paymentConfirmed: false
  });
}

describe('Phase 3 PR 6 — dual-backend read parity (admin doors)', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
  });

  describe('GET /api/admin/delegates', () => {
    it('returns identical pages, order, sanitization, and pagination on both backends', async () => {
      // Firebase erasure PR 2 (2026-12-08): the delegates-list route is
      // D1-only, so the scenario runs against D1 only. The pinned values are
      // the ones the deleted fs leg used to produce.
      const db = createTestD1();
      await seedD1Delegates(db);
      d1State.db = db;
      const d1Page1 = await (await adminGet('/api/admin/delegates?limit=2')).json();
      expect(d1Page1.success).toBe(true);
      expect(d1Page1.delegates).toHaveLength(2);
      expect(d1Page1.delegates.map((d: any) => d.id)).toEqual(['del-1', 'del-2']);
      expect(d1Page1.delegates[0].pinHash).toBeUndefined();
      expect(d1Page1.delegates[1].activeSessionIds).toEqual(['s1', 's2']);
      expect(d1Page1.hasMore).toBe(true);
      expect(d1Page1.nextCursor).toBeTruthy();

      const d1Page2 = await (await adminGet(`/api/admin/delegates?limit=2&cursor=${d1Page1.nextCursor}`)).json();
      expect(d1Page2.delegates.map((d: any) => d.id)).toEqual(['del-3', 'del-4']);
      expect(d1Page2.hasMore).toBe(true);
    });
  });

  describe('GET /api/admin/income/summary', () => {
    it('aligns an undercounting summary once, then serves O(1)', async () => {
      // Firebase erasure PR 2 batch 10 (2026-12-08): the income routes are
      // D1-only, so the scenario runs against D1 only. The pinned values are
      // the ones the deleted fs leg used to produce.
      const db = createTestD1();
      await seedD1Income(db);
      d1State.db = db;
      const first = await (await adminGet('/api/admin/income/summary')).json();
      expect(first).toMatchObject({ success: true, data: { totalIncomeEgp: 350, recounted: true } });
      const second = await (await adminGet('/api/admin/income/summary')).json();
      expect(second).toMatchObject({ success: true, data: { totalIncomeEgp: 350, recounted: false } });
    });

    it('never lowers the total — money already received from deleted garages stays', async () => {
      const db = createTestD1();
      await seedD1Income(db);
      await insertAdminSummary(db, { totalAdminRevenue: 500, totalGarages: 3 });
      d1State.db = db;
      const body = await (await adminGet('/api/admin/income/summary')).json();
      expect(body.data.totalIncomeEgp).toBe(500);
    });
  });

  describe('GET /api/admin/income/history', () => {
    it('returns paid_grant-only pages with legacy name resolution', async () => {
      // Firebase erasure PR 2 batch 10 (2026-12-08): D1 only.
      const db = createTestD1();
      await seedD1Income(db);
      d1State.db = db;
      const page1 = await (await adminGet('/api/admin/income/history?limit=2')).json();
      expect(page1.success).toBe(true);
      expect(page1.data.rows.map((r: any) => r.id)).toEqual(['lg-3', 'lg-2']);
      expect(page1.data.hasMore).toBe(true);
      expect(page1.data.rows.find((r: any) => r.id === 'lg-2').garageName).toBe('Garage Two');
      expect(page1.data.rows.some((r: any) => r.id === 'lg-4')).toBe(false);

      const page2 = await (await adminGet(`/api/admin/income/history?limit=2&cursor=${page1.data.nextCursor}`)).json();
      expect(page2.data.rows.map((r: any) => r.id)).toEqual(['lg-1']);
      expect(page2.data.hasMore).toBe(false);
      expect(decodeCursorPayload(page1.data.nextCursor).scope).toBe('income-history');
    });
  });
});
