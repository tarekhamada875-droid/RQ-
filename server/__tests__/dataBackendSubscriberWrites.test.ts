/**
 * Phase 3 PR 7 — subscriber write routes (D1-only after Firebase erasure).
 *
 * Firebase erasure PR 2 batch 6 (2026-12-08): the fs leg was deleted;
 * the D1 leg is the only leg. The pinned values from the deleted fs leg
 * are preserved as literal assertions.
 */
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MockFirestore, mockAdminAuth, installDefaultWorkerTestSessionHeaders } from '../workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../workerTestD1';
import { createTestD1 } from '../db/testD1';
import { insertGarage, getGarageDoc } from '../db/repos/garages';
import { insertSubscriber } from '../db/repos/subscribers';
import { getDailyStatsDoc } from '../db/repos/dailyStats';
import { getCairoDateKey } from '../projections';
import { validatePlate } from '../validation';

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

const authedFetch = (method: string, path: string, body?: unknown) => api.fetch(new Request(`http://localhost${path}`, {
  method,
  headers: {
    Authorization: 'Bearer valid-admin-token',
    ...(body !== undefined ? { 'content-type': 'application/json' } : {})
  },
  ...(body !== undefined ? { body: JSON.stringify(body) } : {})
}), workerEnv);

const todayKey = getCairoDateKey(new Date());
const { plateNumber: PLATE_NUMBER, plateRaw: PLATE_RAW } = validatePlate('أ ب ج 1234');
const SUB_ID = `plate_${Buffer.from(PLATE_RAW).toString('base64url')}`;
const CURRENT_DATES = { startDate: '2026-11-01', endDate: '2026-11-30' };
const NEW_DATES = { startDate: '2026-12-01', endDate: '2026-12-31' };

async function seedD1Garage(db: NonNullable<D1BackendTestState['db']>, overrides: Record<string, unknown> = {}) {
  await insertGarage(db, { id: 'g1', name: 'Garage One', billingModel: 'prepaid_credits' });
  await db.prepare(
    'UPDATE garages SET credits = ?, totalRevenue = ?, todayRevenue = ?, lastTransactionDate = ? WHERE id = ?'
  ).bind(
    overrides.credits ?? 5,
    overrides.totalRevenue ?? 100,
    overrides.todayRevenue ?? 0,
    overrides.lastTransactionDate ?? '2026-01-01',
    'g1'
  ).run();
}

async function seedD1Subscriber(db: NonNullable<D1BackendTestState['db']>) {
  await insertSubscriber(db, {
    garageId: 'g1',
    id: SUB_ID,
    plateNumber: PLATE_NUMBER,
    plateNumberRaw: PLATE_RAW,
    startDate: CURRENT_DATES.startDate,
    endDate: CURRENT_DATES.endDate,
    createdAt: new Date('2026-11-01T10:00:00.000Z').getTime(),
    extra: { ownerName: 'سامي', phone: '01234567891' }
  });
}

describe('Phase 3 PR 7 — subscriber write routes (D1-only, money path)', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
  });

  it('adds a subscriber and rejects a duplicate', async () => {
    const db = createTestD1();
    await seedD1Garage(db);
    d1State.db = db;
    const add = await (await authedFetch('POST', '/api/subscribers/add', {
      garageId: 'g1',
      subscriberData: { plateNumberRaw: PLATE_RAW, ownerName: 'سامي', phone: '01234567891', ...NEW_DATES }
    })).json();
    expect(add).toEqual({ success: true, id: SUB_ID });
    const dup = await (await authedFetch('POST', '/api/subscribers/add', {
      garageId: 'g1',
      subscriberData: { plateNumberRaw: PLATE_RAW, ...NEW_DATES }
    })).json();
    expect(dup).toEqual({ success: false, error: 'هذا المشترك مسجل بالفعل' });
  });

  it('runs the renewal money path (debit, ledger, counters, daily stats)', async () => {
    const db = createTestD1();
    await seedD1Garage(db);
    await seedD1Subscriber(db);
    d1State.db = db;
    const renew = await (await authedFetch('POST', '/api/subscribers/renew', {
      garageId: 'g1', subscriberId: SUB_ID, newDates: NEW_DATES
    })).json();
    expect(renew.success).toBe(true);
    expect(renew.credits).toBe(4);
    expect(renew.creditDebit.amount).toBe(1);
    expect(renew.creditDebit.ledgerEntryId).toContain('g1:subscriber_renewal_debit:');
    const noop = await (await authedFetch('POST', '/api/subscribers/renew', {
      garageId: 'g1', subscriberId: SUB_ID, newDates: NEW_DATES
    })).json();
    expect(noop).toEqual({ success: true, credits: 4 });
    const garage = await getGarageDoc(db, 'g1');
    expect(garage?.credits).toBe(4);
    expect(garage?.totalRevenue).toBe(101);
    expect(garage?.todayRevenue).toBe(1);
    const stats = await getDailyStatsDoc(db, 'g1', todayKey);
    expect(stats?.revenue).toBe(1);
  });

  it('rejects a renewal without credits', async () => {
    const db = createTestD1();
    await seedD1Garage(db, { credits: 0 });
    await seedD1Subscriber(db);
    d1State.db = db;
    const broke = await (await authedFetch('POST', '/api/subscribers/renew', {
      garageId: 'g1', subscriberId: SUB_ID, newDates: NEW_DATES
    })).json();
    expect(broke.success).toBe(false);
  });

  it('enforces the update immutability rules and the missing-record contract', async () => {
    const db = createTestD1();
    await seedD1Garage(db);
    await seedD1Subscriber(db);
    d1State.db = db;
    const plate = await (await authedFetch('POST', '/api/subscribers/update', {
      garageId: 'g1', subscriberId: SUB_ID, subscriberData: { plateNumberRaw: 'س ص ع 9999' }
    })).json();
    expect(plate).toEqual({ success: false, error: 'لا يمكن تعديل رقم لوحة المشترك بعد إنشائه' });
    const dates = await (await authedFetch('POST', '/api/subscribers/update', {
      garageId: 'g1', subscriberId: SUB_ID, subscriberData: { endDate: '2027-01-31' }
    })).json();
    expect(dates).toEqual({ success: false, error: 'لا يمكن تعديل تواريخ الاشتراك من هنا — استخدم زر التجديد لتغيير تاريخ الانتهاء' });
    const rename = await (await authedFetch('POST', '/api/subscribers/update', {
      garageId: 'g1', subscriberId: SUB_ID, subscriberData: { ownerName: 'كريم' }
    })).json();
    expect(rename).toEqual({ success: true });
    const missing = await (await authedFetch('POST', '/api/subscribers/update', {
      garageId: 'g1', subscriberId: 'plate_missing', subscriberData: { ownerName: 'x' }
    })).json();
    expect(missing).toEqual({ success: false, error: 'المشترك غير موجود' });
  });

  it('deletes a subscriber and blocks deletion-fenced garages', async () => {
    const db = createTestD1();
    await seedD1Garage(db);
    await seedD1Subscriber(db);
    await db.prepare('UPDATE garages SET isDeleting = 1 WHERE id = ?').bind('g1').run();
    d1State.db = db;
    const fenced = await (await authedFetch('POST', '/api/subscribers/delete', {
      garageId: 'g1', subscriberId: SUB_ID
    })).json();
    expect(fenced.success).toBe(false);
    await db.prepare('UPDATE garages SET isDeleting = 0 WHERE id = ?').bind('g1').run();
    const del = await (await authedFetch('POST', '/api/subscribers/delete', {
      garageId: 'g1', subscriberId: SUB_ID
    })).json();
    expect(del).toEqual({ success: true });
    const gone = await (await authedFetch('POST', '/api/subscribers/delete', {
      garageId: 'g1', subscriberId: SUB_ID
    })).json();
    expect(gone.success).toBe(false);
  });
});
