/**
 * Phase 3 PR 7 — dual-backend parity for the subscriber write routes,
 * including the renewal money path (guarded credit debit, deterministic
 * ledger entry, garage counters, daily_stats, maintained daily summary).
 *
 * The same scenario is seeded against Firestore (MockFirestore) and D1
 * (TestD1), then the same requests run through the same app instance with
 * only DATA_BACKEND/DB differing. Responses and persisted money state must
 * match — the existing route tests encode the owner's contract.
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

function seedFirestoreGarage(overrides: Record<string, unknown> = {}) {
  mockDb.seed('garages/g1', {
    name: 'Garage One',
    billingModel: 'prepaid_credits',
    credits: 5,
    totalRevenue: 100,
    todayRevenue: 0,
    lastTransactionDate: '2026-01-01',
    ...overrides
  });
}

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

function seedFirestoreSubscriber() {
  mockDb.seed(`garages/g1/subscribers/${SUB_ID}`, {
    plateNumber: PLATE_NUMBER,
    plateNumberRaw: PLATE_RAW,
    ...CURRENT_DATES,
    ownerName: 'سامي',
    phone: '01234567891',
    garageId: 'g1',
    id: SUB_ID,
    createdAt: new Date('2026-11-01T10:00:00.000Z')
  });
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

/**
 * Volatile-field normalization for doc comparisons: createdAt differs by
 * run-to-run milliseconds, and D1 NULL columns mean "field never written"
 * (Firestore absent), so null-valued keys are dropped before comparing.
 */
function normalizeSubscriberDoc(doc: Record<string, unknown>): Record<string, unknown> {
  const { createdAt, ...rest } = doc;
  return Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== null));
}

describe('Phase 3 PR 7 — dual-backend subscriber write parity (money path)', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
  });

  it('adds a subscriber identically and rejects a duplicate identically', async () => {
    seedFirestoreGarage();
    const fsAdd = await (await authedFetch('POST', '/api/subscribers/add', {
      garageId: 'g1',
      subscriberData: { plateNumberRaw: PLATE_RAW, ownerName: 'سامي', phone: '01234567891', ...NEW_DATES }
    })).json();
    expect(fsAdd).toEqual({ success: true, id: SUB_ID });
    const fsDup = await (await authedFetch('POST', '/api/subscribers/add', {
      garageId: 'g1',
      subscriberData: { plateNumberRaw: PLATE_RAW, ...NEW_DATES }
    })).json();
    expect(fsDup.success).toBe(false);

    // Firebase erasure PR 2 batch 5: the subscribers-list door is D1-only,
    // so the list leg is a pinned D1 expectation instead of an FS comparison.
    const db = createTestD1();
    await seedD1Garage(db);
    d1State.db = db;
    const d1Add = await (await authedFetch('POST', '/api/subscribers/add', {
      garageId: 'g1',
      subscriberData: { plateNumberRaw: PLATE_RAW, ownerName: 'سامي', phone: '01234567891', ...NEW_DATES }
    })).json();
    expect(d1Add).toEqual(fsAdd);
    const d1Dup = await (await authedFetch('POST', '/api/subscribers/add', {
      garageId: 'g1',
      subscriberData: { plateNumberRaw: PLATE_RAW, ...NEW_DATES }
    })).json();
    expect(d1Dup).toEqual(fsDup);
    const d1List = await (await authedFetch('GET', `/api/garages/g1/subscribers?limit=10`)).json();
    expect(d1List.success).toBe(true);
    expect(d1List.data.subscribers).toHaveLength(1);
    expect(normalizeSubscriberDoc(d1List.data.subscribers[0])).toMatchObject({
      id: SUB_ID,
      garageId: 'g1',
      plateNumberRaw: PLATE_RAW,
      ...NEW_DATES
    });
  });

  it('runs the renewal money path identically (debit, ledger, counters, daily stats)', async () => {
    seedFirestoreGarage();
    seedFirestoreSubscriber();
    const fsRenew = await (await authedFetch('POST', '/api/subscribers/renew', {
      garageId: 'g1', subscriberId: SUB_ID, newDates: NEW_DATES
    })).json();
    expect(fsRenew.success).toBe(true);
    expect(fsRenew.credits).toBe(4);
    expect(fsRenew.creditDebit.amount).toBe(1);
    expect(fsRenew.creditDebit.ledgerEntryId).toContain('g1:subscriber_renewal_debit:');
    const fsNoop = await (await authedFetch('POST', '/api/subscribers/renew', {
      garageId: 'g1', subscriberId: SUB_ID, newDates: NEW_DATES
    })).json();
    expect(fsNoop).toEqual({ success: true, credits: 4 });
    const fsGarage = mockDb.records.get('garages/g1');
    expect(fsGarage.credits).toBe(4);
    expect(fsGarage.totalRevenue).toBe(101);
    expect(fsGarage.todayRevenue).toBe(1);
    const fsStats = mockDb.records.get(`garages/g1/daily_stats/${todayKey}`);

    const db = createTestD1();
    await seedD1Garage(db);
    await seedD1Subscriber(db);
    d1State.db = db;
    const d1Renew = await (await authedFetch('POST', '/api/subscribers/renew', {
      garageId: 'g1', subscriberId: SUB_ID, newDates: NEW_DATES
    })).json();
    expect(d1Renew.success).toBe(fsRenew.success);
    expect(d1Renew.credits).toBe(fsRenew.credits);
    expect(d1Renew.creditDebit.amount).toBe(fsRenew.creditDebit.amount);
    expect(d1Renew.creditDebit.ledgerEntryId).toContain('g1:subscriber_renewal_debit:');
    const d1Noop = await (await authedFetch('POST', '/api/subscribers/renew', {
      garageId: 'g1', subscriberId: SUB_ID, newDates: NEW_DATES
    })).json();
    expect(d1Noop).toEqual(fsNoop);
    const d1Garage = await getGarageDoc(db, 'g1');
    expect(d1Garage?.credits).toBe(4);
    expect(d1Garage?.totalRevenue).toBe(101);
    expect(d1Garage?.todayRevenue).toBe(1);
    expect(d1Garage?.lastTransactionDate).toBe(fsGarage.lastTransactionDate);
    const d1Stats = await getDailyStatsDoc(db, 'g1', todayKey);
    expect(d1Stats?.revenue).toBe(fsStats.revenue);
    expect(d1Stats?.count).toBe(fsStats.count);
    expect(d1Stats?.report).toEqual(fsStats.report);
  });

  it('rejects a renewal without credits identically', async () => {
    seedFirestoreGarage({ credits: 0 });
    seedFirestoreSubscriber();
    const fsBroke = await (await authedFetch('POST', '/api/subscribers/renew', {
      garageId: 'g1', subscriberId: SUB_ID, newDates: NEW_DATES
    })).json();
    expect(fsBroke.success).toBe(false);

    const db = createTestD1();
    await seedD1Garage(db, { credits: 0 });
    await seedD1Subscriber(db);
    d1State.db = db;
    const d1Broke = await (await authedFetch('POST', '/api/subscribers/renew', {
      garageId: 'g1', subscriberId: SUB_ID, newDates: NEW_DATES
    })).json();
    expect(d1Broke).toEqual(fsBroke);
  });

  it('enforces the update immutability rules and the deletion fence identically', async () => {
    seedFirestoreGarage();
    seedFirestoreSubscriber();
    const fsPlate = await (await authedFetch('POST', '/api/subscribers/update', {
      garageId: 'g1', subscriberId: SUB_ID, subscriberData: { plateNumberRaw: 'س ص ع 9999' }
    })).json();
    const fsDates = await (await authedFetch('POST', '/api/subscribers/update', {
      garageId: 'g1', subscriberId: SUB_ID, subscriberData: { endDate: '2027-01-31' }
    })).json();
    const fsRename = await (await authedFetch('POST', '/api/subscribers/update', {
      garageId: 'g1', subscriberId: SUB_ID, subscriberData: { ownerName: 'كريم' }
    })).json();
    expect(fsRename).toEqual({ success: true });
    const fsMissing = await (await authedFetch('POST', '/api/subscribers/update', {
      garageId: 'g1', subscriberId: 'plate_missing', subscriberData: { ownerName: 'x' }
    })).json();

    const db = createTestD1();
    await seedD1Garage(db);
    await seedD1Subscriber(db);
    d1State.db = db;
    const d1Plate = await (await authedFetch('POST', '/api/subscribers/update', {
      garageId: 'g1', subscriberId: SUB_ID, subscriberData: { plateNumberRaw: 'س ص ع 9999' }
    })).json();
    expect(d1Plate).toEqual(fsPlate);
    const d1Dates = await (await authedFetch('POST', '/api/subscribers/update', {
      garageId: 'g1', subscriberId: SUB_ID, subscriberData: { endDate: '2027-01-31' }
    })).json();
    expect(d1Dates).toEqual(fsDates);
    const d1Rename = await (await authedFetch('POST', '/api/subscribers/update', {
      garageId: 'g1', subscriberId: SUB_ID, subscriberData: { ownerName: 'كريم' }
    })).json();
    expect(d1Rename).toEqual(fsRename);
    const d1Missing = await (await authedFetch('POST', '/api/subscribers/update', {
      garageId: 'g1', subscriberId: 'plate_missing', subscriberData: { ownerName: 'x' }
    })).json();
    expect(d1Missing).toEqual(fsMissing);
  });

  it('deletes a subscriber identically and blocks deletion-fenced garages identically', async () => {
    seedFirestoreGarage({ isDeleting: true });
    seedFirestoreSubscriber();
    const fsFenced = await (await authedFetch('POST', '/api/subscribers/delete', {
      garageId: 'g1', subscriberId: SUB_ID
    })).json();
    expect(fsFenced.success).toBe(false);
    mockDb.seed('garages/g1', { name: 'Garage One', billingModel: 'prepaid_credits', credits: 5, isDeleting: false });
    const fsDelete = await (await authedFetch('POST', '/api/subscribers/delete', {
      garageId: 'g1', subscriberId: SUB_ID
    })).json();
    expect(fsDelete).toEqual({ success: true });
    const fsGone = await (await authedFetch('POST', '/api/subscribers/delete', {
      garageId: 'g1', subscriberId: SUB_ID
    })).json();
    expect(fsGone.success).toBe(false);

    const db = createTestD1();
    await seedD1Garage(db);
    await seedD1Subscriber(db);
    await db.prepare('UPDATE garages SET isDeleting = 1 WHERE id = ?').bind('g1').run();
    d1State.db = db;
    const d1Fenced = await (await authedFetch('POST', '/api/subscribers/delete', {
      garageId: 'g1', subscriberId: SUB_ID
    })).json();
    expect(d1Fenced).toEqual(fsFenced);
    await db.prepare('UPDATE garages SET isDeleting = 0 WHERE id = ?').bind('g1').run();
    const d1Delete = await (await authedFetch('POST', '/api/subscribers/delete', {
      garageId: 'g1', subscriberId: SUB_ID
    })).json();
    expect(d1Delete).toEqual(fsDelete);
    const d1Gone = await (await authedFetch('POST', '/api/subscribers/delete', {
      garageId: 'g1', subscriberId: SUB_ID
    })).json();
    expect(d1Gone).toEqual(fsGone);
  });
});
