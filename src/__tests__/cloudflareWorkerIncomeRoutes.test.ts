import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MockFirestore, mockAdminAuth, installDefaultWorkerTestSessionHeaders } from '../../server/workerTestFirestore';
import { type D1BackendTestState } from '../../server/workerTestD1';
import { createTestD1 } from '../../server/db/testD1';
import { insertGarage, updateGarageFields } from '../../server/db/repos/garages';
import { insertAdminSummary } from '../../server/db/repos/adminSummary';
import { insertLedgerEntry } from '../../server/db/repos/creditLedger';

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

import { api } from '../../server/api';
const d1State: D1BackendTestState = { db: null };
installDefaultWorkerTestSessionHeaders(api, mockDb, d1State);

/**
 * Income routes — the admin Income page (الدخل), owner feature 2026-11-23.
 * Covers: one-time alignment of admin_summary/global against the garage-doc
 * counters, the never-lower guarantee (deleted garages keep received income),
 * and the paged paid_grant-only history with legacy garage-name resolution.
 */
describe('Income routes — admin income page', () => {
  // Firebase erasure PR 2 batch 10 (2026-12-08): the income routes are
  // D1-only, so the scenarios seed TestD1 rows instead of Firestore docs.
  const workerEnv = () => ({
    BACKEND_OPERATOR_TOKEN: 'test-operator-token-32-chars-long!!',
    DB: d1State.db
  });

  const adminGet = (path: string) => api.fetch(new Request(`http://localhost${path}`, {
    headers: { Authorization: 'Bearer valid-admin-token' }
  }), workerEnv());

  beforeEach(() => {
    mockDb.clear();
    d1State.db = createTestD1();
  });

  describe('GET /api/admin/income/summary', () => {
    it('aligns the summary once when it undercounts the garage docs, then serves O(1)', async () => {
      const db = d1State.db!;
      await insertGarage(db, { id: 'g1', name: 'جراج أ' });
      await insertGarage(db, { id: 'g2', name: 'جراج ب' });
      await insertGarage(db, { id: 'g3', name: 'بدون دخل' });
      await updateGarageFields(db, 'g1', { totalAdminRevenue: 100 });
      await updateGarageFields(db, 'g2', { totalAdminRevenue: 250 });
      await insertAdminSummary(db, { totalAdminRevenue: 200, totalGarages: 3 });

      const first = await (await adminGet('/api/admin/income/summary')).json();
      // 200 (stored) + 350-200 missing (approval-path grants before the
      // 2026-11-21 audit fix never fed the summary) = 350.
      expect(first).toMatchObject({ success: true, data: { totalIncomeEgp: 350, recounted: true } });

      const summaryRow = await db.prepare('SELECT totalAdminRevenue, totalGarages, extraJson FROM admin_summary WHERE id = ?').bind('global').first() as any;
      expect(Number(summaryRow.totalAdminRevenue)).toBe(350);
      expect(JSON.parse(summaryRow.extraJson).incomeRecountAt).toBeDefined();
      // merge — unrelated summary fields survive the alignment write
      expect(Number(summaryRow.totalGarages)).toBe(3);

      const second = await (await adminGet('/api/admin/income/summary')).json();
      expect(second).toMatchObject({ success: true, data: { totalIncomeEgp: 350, recounted: false } });
      const rowAfter = await db.prepare('SELECT totalAdminRevenue, totalGarages, extraJson FROM admin_summary WHERE id = ?').bind('global').first() as any;
      expect(rowAfter).toEqual(summaryRow);
    });

    it('never lowers the total — money already received from deleted garages stays', async () => {
      const db = d1State.db!;
      // The summary carries 900 (incl. income from since-deleted garages);
      // surviving garage docs only add up to 100.
      await insertAdminSummary(db, { totalAdminRevenue: 900 });
      await insertGarage(db, { id: 'g1', name: 'جراج أ' });
      await updateGarageFields(db, 'g1', { totalAdminRevenue: 100 });

      const body = await (await adminGet('/api/admin/income/summary')).json();
      expect(body).toMatchObject({ success: true, data: { totalIncomeEgp: 900, recounted: true } });
    });

    it('creates the summary doc when it has never existed', async () => {
      const db = d1State.db!;
      await insertGarage(db, { id: 'g1', name: 'جراج أ' });
      await updateGarageFields(db, 'g1', { totalAdminRevenue: 75 });

      const body = await (await adminGet('/api/admin/income/summary')).json();
      expect(body).toMatchObject({ success: true, data: { totalIncomeEgp: 75, recounted: true } });
      const summaryRow = await db.prepare('SELECT totalAdminRevenue FROM admin_summary WHERE id = ?').bind('global').first() as any;
      expect(Number(summaryRow.totalAdminRevenue)).toBe(75);
    });

    it('requires the admin role', async () => {
      const garageRes = await api.fetch(new Request('http://localhost/api/admin/income/summary', {
        headers: { Authorization: 'Bearer valid-garage-token-garage-a' }
      }), workerEnv());
      expect(garageRes.status).toBe(403);

      const anonRes = await api.fetch(new Request('http://localhost/api/admin/income/summary'), workerEnv());
      expect(anonRes.status).toBe(401);
    });
  });

  describe('GET /api/admin/income/history', () => {
    it('returns only paid_grant rows newest-first and resolves legacy garage names', async () => {
      const db = d1State.db!;
      await insertLedgerEntry(db, {
        id: 'row-old', garageId: 'g1', kind: 'paid_grant', amount: 50, paymentAmountEgp: 500,
        balanceAfter: 60, occurredAt: '2026-11-01T10:00:00.000Z',
        reason: 'دفعة نقدية', source: 'admin_entered_grant'
      });
      await insertLedgerEntry(db, {
        id: 'row-new', garageId: 'g2', kind: 'paid_grant', amount: 100, paymentAmountEgp: 1000,
        balanceAfter: 160, occurredAt: '2026-11-20T10:00:00.000Z',
        reason: 'طلب مندوب', source: 'credit_request_approval',
        garageName: 'جراج ب'
      });
      await insertLedgerEntry(db, {
        id: 'row-debit', garageId: 'g1', kind: 'regular_entry_debit', amount: 1,
        occurredAt: '2026-11-21T10:00:00.000Z'
      });
      await insertGarage(db, { id: 'g1', name: 'جراج أ' });
      // g2 deliberately absent: the row carries its stamped name already.

      const response = await adminGet('/api/admin/income/history?limit=50');
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.data.rows).toHaveLength(2);
      expect(body.data.rows[0].id).toBe('row-new');
      expect(body.data.rows[0].garageName).toBe('جراج ب');
      expect(body.data.rows[1].id).toBe('row-old');
      expect(body.data.rows[1].garageName).toBe('جراج أ');
      expect(body.data.hasMore).toBe(false);
      expect(body.data.nextCursor).toBeNull();
    });

    it('pages through history with cursors without repeating or skipping rows', async () => {
      const db = d1State.db!;
      for (let i = 0; i < 5; i += 1) {
        await insertLedgerEntry(db, {
          id: `row-${i}`, garageId: 'g1', kind: 'paid_grant', amount: 10, paymentAmountEgp: 100,
          occurredAt: new Date(Date.UTC(2026, 10, 20 - i)).toISOString(),
          source: 'admin_entered_grant'
        });
      }
      await insertGarage(db, { id: 'g1', name: 'جراج أ' });

      const page1 = await (await adminGet('/api/admin/income/history?limit=2')).json();
      expect(page1.data.rows).toHaveLength(2);
      expect(page1.data.hasMore).toBe(true);
      expect(page1.data.nextCursor).toBeTruthy();

      const page2 = await (await adminGet(`/api/admin/income/history?limit=2&cursor=${encodeURIComponent(page1.data.nextCursor)}`)).json();
      expect(page2.data.rows).toHaveLength(2);
      expect(page2.data.hasMore).toBe(true);

      const page3 = await (await adminGet(`/api/admin/income/history?limit=2&cursor=${encodeURIComponent(page2.data.nextCursor)}`)).json();
      expect(page3.data.rows).toHaveLength(1);
      expect(page3.data.hasMore).toBe(false);

      const ids = [...page1.data.rows, ...page2.data.rows, ...page3.data.rows].map((row: any) => row.id).sort();
      expect(ids).toEqual(['row-0', 'row-1', 'row-2', 'row-3', 'row-4']);
    });

    it('requires the admin role', async () => {
      const delegateRes = await api.fetch(new Request('http://localhost/api/admin/income/history', {
        headers: { Authorization: 'Bearer valid-delegate-token' }
      }), workerEnv());
      expect(delegateRes.status).toBe(403);

      const anonRes = await api.fetch(new Request('http://localhost/api/admin/income/history'), workerEnv());
      expect(anonRes.status).toBe(401);
    });
  });
});
