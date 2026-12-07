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

function seedFirestoreDelegates() {
  for (const d of DELEGATE_SEEDS) {
    // Seed the COMPLETE doc shape: a real delegate doc written by the delegates
    // route always carries these fields, and the D1 row exposes the same columns.
    mockDb.seed(`delegates/${d.id}`, {
      name: d.name,
      phone: d.phone,
      status: d.status,
      totalCommissionEarned: null,
      totalRechargedAmount: null,
      lastSettledAt: null,
      currentSessionId: null,
      createdAt: new Date(d.createdAt),
      updatedAt: new Date(d.createdAt),
      note: d.note,
      ...(d.pinHash ? { pinHash: d.pinHash } : {}),
      ...(d.activeSessionIds ? { activeSessionIds: d.activeSessionIds } : {})
    });
  }
}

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

function seedFirestoreIncome() {
  mockDb.seed('garages/g1', { name: 'Garage One', totalAdminRevenue: 100 });
  mockDb.seed('garages/g2', { name: 'Garage Two', totalAdminRevenue: 250 });
  mockDb.seed('garages/g3', { name: 'Garage Three' });
  mockDb.seed('admin_summary/global', { totalAdminRevenue: 200, totalGarages: 3 });

  mockDb.seed('credit_ledger/lg-1', {
    kind: 'paid_grant',
    garageId: 'g1',
    garageName: 'Garage One',
    amount: 10,
    paymentAmountEgp: 10,
    balanceAfter: 10,
    occurredAt: '2026-12-01T10:00:00.000Z',
    reason: 'credit_grant',
    source: 'request-approval'
  });
  mockDb.seed('credit_ledger/lg-2', {
    kind: 'paid_grant',
    garageId: 'g2',
    amount: 5,
    paymentAmountEgp: 5,
    balanceAfter: 5,
    occurredAt: '2026-12-02T10:00:00.000Z',
    reason: 'credit_grant',
    source: 'request-approval'
  });
  mockDb.seed('credit_ledger/lg-3', {
    kind: 'paid_grant',
    garageId: 'g1',
    garageName: 'Garage One',
    amount: 2,
    paymentAmountEgp: 2,
    balanceAfter: 2,
    occurredAt: '2026-12-03T10:00:00.000Z',
    reason: 'credit_grant',
    source: 'request-approval'
  });
  mockDb.seed('credit_ledger/lg-4', {
    kind: 'debit',
    garageId: 'g1',
    garageName: 'Garage One',
    amount: 1,
    occurredAt: '2026-12-03T11:00:00.000Z',
    reason: 'regular_vehicle_entry'
  });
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
      mockDb.clear();
      seedFirestoreDelegates();
      const fsPage1 = await (await adminGet('/api/admin/delegates?limit=2')).json();
      expect(fsPage1.success).toBe(true);
      expect(fsPage1.delegates).toHaveLength(2);
      expect(fsPage1.delegates.map((d: any) => d.id)).toEqual(['del-1', 'del-2']);
      expect(fsPage1.delegates[0].pinHash).toBeUndefined();
      expect(fsPage1.delegates[1].activeSessionIds).toEqual(['s1', 's2']);
      expect(fsPage1.hasMore).toBe(true);
      expect(fsPage1.nextCursor).toBeTruthy();

      const fsPage2 = await (await adminGet(`/api/admin/delegates?limit=2&cursor=${fsPage1.nextCursor}`)).json();
      expect(fsPage2.delegates.map((d: any) => d.id)).toEqual(['del-3', 'del-4']);
      expect(fsPage2.hasMore).toBe(true);

      const db = createTestD1();
      await seedD1Delegates(db);
      d1State.db = db;
      const d1Page1 = await (await adminGet('/api/admin/delegates?limit=2')).json();
      expect(d1Page1).toEqual(fsPage1);
      expect(d1Page1.delegates[0].createdAt).toBe(fsPage1.delegates[0].createdAt);

      const d1Page2 = await (await adminGet(`/api/admin/delegates?limit=2&cursor=${d1Page1.nextCursor}`)).json();
      expect(d1Page2).toEqual(fsPage2);
    });
  });

  describe('GET /api/admin/income/summary', () => {
    it('aligns an undercounting summary identically, then serves O(1) on both backends', async () => {
      seedFirestoreIncome();
      const fsFirst = await (await adminGet('/api/admin/income/summary')).json();
      expect(fsFirst).toMatchObject({ success: true, data: { totalIncomeEgp: 350, recounted: true } });
      const fsSecond = await (await adminGet('/api/admin/income/summary')).json();
      expect(fsSecond).toMatchObject({ success: true, data: { totalIncomeEgp: 350, recounted: false } });

      const db = createTestD1();
      await seedD1Income(db);
      d1State.db = db;
      const d1First = await (await adminGet('/api/admin/income/summary')).json();
      expect(d1First).toEqual(fsFirst);
      const d1Second = await (await adminGet('/api/admin/income/summary')).json();
      expect(d1Second).toEqual(fsSecond);
    });

    it('never lowers the total on either backend', async () => {
      seedFirestoreIncome();
      mockDb.seed('admin_summary/global', { totalAdminRevenue: 500, totalGarages: 3 });
      const fs = await (await adminGet('/api/admin/income/summary')).json();
      expect(fs.data.totalIncomeEgp).toBe(500);

      const db = createTestD1();
      await seedD1Income(db);
      await insertAdminSummary(db, { totalAdminRevenue: 500, totalGarages: 3 });
      d1State.db = db;
      const d1 = await (await adminGet('/api/admin/income/summary')).json();
      expect(d1).toEqual(fs);
    });
  });

  describe('GET /api/admin/income/history', () => {
    it('returns identical paid_grant-only pages with legacy name resolution on both backends', async () => {
      seedFirestoreIncome();
      const fsPage1 = await (await adminGet('/api/admin/income/history?limit=2')).json();
      expect(fsPage1.success).toBe(true);
      expect(fsPage1.data.rows.map((r: any) => r.id)).toEqual(['lg-3', 'lg-2']);
      expect(fsPage1.data.hasMore).toBe(true);
      expect(fsPage1.data.rows.find((r: any) => r.id === 'lg-2').garageName).toBe('Garage Two');
      expect(fsPage1.data.rows.some((r: any) => r.id === 'lg-4')).toBe(false);

      const fsPage2 = await (await adminGet(`/api/admin/income/history?limit=2&cursor=${fsPage1.data.nextCursor}`)).json();
      expect(fsPage2.data.rows.map((r: any) => r.id)).toEqual(['lg-1']);
      expect(fsPage2.data.hasMore).toBe(false);

      const db = createTestD1();
      await seedD1Income(db);
      d1State.db = db;
      const d1Page1 = await (await adminGet('/api/admin/income/history?limit=2')).json();
      expect({ ...d1Page1, data: { ...d1Page1.data, nextCursor: null } })
        .toEqual({ ...fsPage1, data: { ...fsPage1.data, nextCursor: null } });
      const fsCursor = decodeCursorPayload(fsPage1.data.nextCursor);
      const d1Cursor = decodeCursorPayload(d1Page1.data.nextCursor);
      expect(d1Cursor).toEqual({ ...fsCursor, expiresAt: d1Cursor.expiresAt });
      const d1Page2 = await (await adminGet(`/api/admin/income/history?limit=2&cursor=${d1Page1.data.nextCursor}`)).json();
      expect({ ...d1Page2, data: { ...d1Page2.data, nextCursor: null } })
        .toEqual({ ...fsPage2, data: { ...fsPage2.data, nextCursor: null } });
    });
  });
});
