/**
 * Phase 3 PR 6 — dual-backend parity for the garage-scoped read doors.
 *
 * Same contract as dataBackendReads.test.ts: one scenario seeded against
 * Firestore (MockFirestore) and D1 (TestD1), the same requests through the
 * same app instance with only DATA_BACKEND/DB differing, identical JSON.
 */
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MockFirestore, mockAdminAuth, installDefaultWorkerTestSessionHeaders } from '../workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../workerTestD1';
import { createTestD1 } from '../db/testD1';
import { insertGarage, updateGarageFields } from '../db/repos/garages';
import { insertMaintainedSummary } from '../db/repos/maintainedSummary';
import { insertDailyStats } from '../db/repos/dailyStats';
import { insertActivityLog } from '../db/repos/activityLogs';
import { insertLedgerEntry } from '../db/repos/creditLedger';
import { getCairoDateKey, getCairoDayBounds } from '../projections';
import { normalizeArabicNameKey } from '../garageIdentity';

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

const T0 = new Date('2026-11-01T08:00:00.000Z').getTime();
const TODAY = getCairoDateKey(new Date());

/** Opaque page cursors embed a TTL — compare their decoded payload, not their bytes. */
function decodeCursorPayload(cursor: string): any {
  const padded = cursor.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - cursor.length % 4) % 4);
  return JSON.parse(atob(padded));
}

/** Firestore field name -> D1 column value contract for every garages column. */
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

const G1_OVERRIDES = {
  name: 'Garage Alpha',
  nameKey: normalizeArabicNameKey('Garage Alpha'),
  phone: '01011112222',
  hourlyRate: 10,
  billingModel: 'per_car',
  status: 'active',
  credits: 12,
  carsInside: 9,
  todayCount: 4,
  todayRevenue: 120,
  totalRevenue: 480,
  totalAdminRevenue: 96,
  totalVehiclesOut: 44,
  createdAt: new Date(T0),
  updatedAt: new Date(T0 + 1000),
  activeSessionIds: ['s1', 's2'],
  badge: 'gold'
};

const G2_OVERRIDES = {
  name: 'Garage Beta',
  nameKey: normalizeArabicNameKey('Garage Beta'),
  phone: '01012223333',
  status: 'pending',
  createdAt: new Date(T0 + 2000),
  updatedAt: new Date(T0 + 2000)
};

const G3_OVERRIDES = {
  name: 'Garage Gamma',
  nameKey: normalizeArabicNameKey('Garage Gamma'),
  phone: '01013334444',
  status: 'active',
  createdByDelegateId: 'delegate-uid',
  createdAt: new Date(T0 + 3000),
  updatedAt: new Date(T0 + 3000)
};

function garageDoc(overrides: Record<string, unknown>): Record<string, unknown> {
  return { ...GARAGE_COLUMN_DEFAULTS, ...overrides };
}

function seedFirestoreGarages() {
  mockDb.seed('garages/g1', garageDoc(G1_OVERRIDES));
  mockDb.seed('garages/g2', garageDoc(G2_OVERRIDES));
  mockDb.seed('garages/g3', garageDoc(G3_OVERRIDES));
  mockDb.seed('garages/g1/maintained_summary/current', {
    schemaVersion: 1,
    stale: false,
    carsInside: 5,
    todayEntries: 5,
    todayExits: 3,
    todayRevenue: 150,
    updatedAt: new Date(T0 + 5000)
  });
  mockDb.seed(`garages/g1/maintained_summary/daily_${TODAY}`, {
    schemaVersion: 1,
    stale: false,
    dateId: TODAY,
    carsInside: 5,
    todayEntries: 5,
    todayExits: 3,
    todayRevenue: 150,
    updatedAt: new Date(T0 + 5000)
  });
  mockDb.seed(`garages/g1/daily_stats/${TODAY}`, {
    garageId: 'g1',
    dateId: TODAY,
    count: 4,
    limit: 20,
    revenue: 120,
    reportAggregateVersion: 1,
    report: { entriesByHour: { '10': 2, '11': 2 }, totalAmount: 120 },
    createdAt: new Date(T0 + 6000)
  });
  mockDb.seed('garages/g1/subscribers/sub-1', {
    garageId: 'g1',
    plateNumber: '123',
    plateNumberRaw: 'ABC 123',
    startDate: '2026-11-01',
    endDate: '2026-11-30',
    status: 'active',
    createdAt: new Date(T0 + 100),
    updatedAt: new Date(T0 + 100)
  });
  mockDb.seed('garages/g1/subscribers/sub-2', {
    garageId: 'g1',
    plateNumber: '456',
    plateNumberRaw: 'DEF 456',
    startDate: '2026-11-01',
    endDate: '2026-11-30',
    status: 'active',
    createdAt: new Date(T0 + 200),
    updatedAt: new Date(T0 + 200)
  });
  mockDb.seed('garages/g1/subscribers/sub-3', {
    garageId: 'g1',
    plateNumber: '789',
    plateNumberRaw: 'GHI 789',
    startDate: '2026-11-01',
    endDate: '2026-11-30',
    status: 'expired',
    createdAt: new Date(T0 + 300),
    updatedAt: new Date(T0 + 300)
  });
}

function seedFirestoreLogsAndLedger() {
  const { start } = getCairoDayBounds(TODAY);
  const logs = [
    { id: 'log-1', ms: start.getTime() + 60000, actionType: 'vehicle_entry', details: { plate: 'ABC 123', amount: 10 } },
    { id: 'log-2', ms: start.getTime() + 120000, actionType: 'vehicle_exit', details: { plate: 'ABC 123', amount: 10 } },
    { id: 'log-3', ms: start.getTime() + 180000, actionType: 'vehicle_entry', details: { plate: 'XYZ 999', amount: 10 } },
    { id: 'log-credit', ms: start.getTime() + 240000, actionType: 'credit_grant', details: { amount: 10, paymentAmountEgp: 100 } }
  ];
  for (const log of logs) {
    mockDb.seed(`activity_logs/${log.id}`, {
      garageId: 'g1',
      garageName: 'Garage Alpha',
      actorUid: 'admin-uid',
      actorRole: 'admin',
      staffId: 'admin-uid',
      staffName: 'Admin',
      actionType: log.actionType,
      timestamp: new Date(log.ms),
      expireAt: null,
      createdAt: new Date(log.ms),
      details: log.details
    });
  }
  const ledger = [
    { id: 'cl-1', kind: 'paid_grant', amount: 10, balanceBefore: 0, balanceAfter: 10, occurredAt: '2026-11-01T09:00:00.000Z', entryId: 'e-1', paymentAmountEgp: 100 },
    { id: 'cl-2', kind: 'regular_entry_debit', amount: 1, balanceBefore: 10, balanceAfter: 9, occurredAt: '2026-11-02T09:00:00.000Z', entryId: 'e-2', paymentAmountEgp: null },
    { id: 'cl-3', kind: 'paid_grant', amount: 5, balanceBefore: 9, balanceAfter: 14, occurredAt: '2026-11-03T09:00:00.000Z', entryId: 'e-3', paymentAmountEgp: 50 }
  ];
  for (const row of ledger) {
    mockDb.seed(`credit_ledger/${row.id}`, {
      garageId: 'g1',
      garageName: 'Garage Alpha',
      kind: row.kind,
      amount: row.amount,
      balanceBefore: row.balanceBefore,
      balanceAfter: row.balanceAfter,
      actorUid: 'admin-uid',
      actorRole: 'admin',
      reason: 'test',
      occurredAt: row.occurredAt,
      idempotencyKey: `idem-${row.id}`,
      source: 'test',
      paymentConfirmed: row.kind === 'paid_grant',
      paymentAmountEgp: row.paymentAmountEgp,
      referredGarageId: null,
      createdAt: new Date(T0),
      entryId: row.entryId
    });
  }
}

async function seedD1All(db: NonNullable<D1BackendTestState['db']>) {
  await insertGarage(db, {
    id: 'g1',
    name: G1_OVERRIDES.name,
    nameKey: G1_OVERRIDES.nameKey,
    phone: G1_OVERRIDES.phone,
    hourlyRate: G1_OVERRIDES.hourlyRate,
    billingModel: G1_OVERRIDES.billingModel,
    status: G1_OVERRIDES.status,
    activeSessionIds: G1_OVERRIDES.activeSessionIds,
    createdAt: T0,
    updatedAt: T0 + 1000,
    extra: { badge: 'gold' }
  });
  await updateGarageFields(db, 'g1', {
    credits: 12,
    carsInside: 9,
    todayCount: 4,
    todayRevenue: 120,
    totalRevenue: 480,
    totalAdminRevenue: 96,
    totalVehiclesOut: 44,
    updatedAt: T0 + 1000
  });
  await insertGarage(db, {
    id: 'g2',
    name: G2_OVERRIDES.name,
    nameKey: G2_OVERRIDES.nameKey,
    phone: G2_OVERRIDES.phone,
    status: G2_OVERRIDES.status,
    createdAt: T0 + 2000,
    updatedAt: T0 + 2000
  });
  await insertGarage(db, {
    id: 'g3',
    name: G3_OVERRIDES.name,
    nameKey: G3_OVERRIDES.nameKey,
    phone: G3_OVERRIDES.phone,
    status: G3_OVERRIDES.status,
    createdByDelegateId: 'delegate-uid',
    createdAt: T0 + 3000,
    updatedAt: T0 + 3000
  });
  await insertMaintainedSummary(db, 'g1', 'current', {
    schemaVersion: 1,
    stale: false,
    carsInside: 5,
    todayEntries: 5,
    todayExits: 3,
    todayRevenue: 150,
    updatedAt: T0 + 5000
  });
  await insertMaintainedSummary(db, 'g1', `daily_${TODAY}`, {
    schemaVersion: 1,
    stale: false,
    dateId: TODAY,
    carsInside: 5,
    todayEntries: 5,
    todayExits: 3,
    todayRevenue: 150,
    updatedAt: T0 + 5000
  });
  await insertDailyStats(db, 'g1', TODAY, {
    count: 4,
    limit: 20,
    revenue: 120,
    reportAggregateVersion: 1,
    report: { entriesByHour: { '10': 2, '11': 2 }, totalAmount: 120 },
    createdAt: T0 + 6000
  });
  for (const [id, fields] of [
    ['sub-1', { plateNumber: '123', plateNumberRaw: 'ABC 123', ms: T0 + 100 }],
    ['sub-2', { plateNumber: '456', plateNumberRaw: 'DEF 456', ms: T0 + 200 }],
    ['sub-3', { plateNumber: '789', plateNumberRaw: 'GHI 789', ms: T0 + 300 }]
  ] as const) {
    await db.prepare(
      `INSERT INTO subscribers (garageId, id, plateNumber, plateNumberRaw, startDate, endDate, status, createdAt, updatedAt, extraJson)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`
    ).bind('g1', id, fields.plateNumber, fields.plateNumberRaw, '2026-11-01', '2026-11-30', id === 'sub-3' ? 'expired' : 'active', fields.ms, fields.ms).run();
  }
  const { start } = getCairoDayBounds(TODAY);
  const logs = [
    { id: 'log-1', ms: start.getTime() + 60000, actionType: 'vehicle_entry', details: { plate: 'ABC 123', amount: 10 } },
    { id: 'log-2', ms: start.getTime() + 120000, actionType: 'vehicle_exit', details: { plate: 'ABC 123', amount: 10 } },
    { id: 'log-3', ms: start.getTime() + 180000, actionType: 'vehicle_entry', details: { plate: 'XYZ 999', amount: 10 } },
    { id: 'log-credit', ms: start.getTime() + 240000, actionType: 'credit_grant', details: { amount: 10, paymentAmountEgp: 100 } }
  ];
  for (const log of logs) {
    await insertActivityLog(db, {
      id: log.id,
      garageId: 'g1',
      actionType: log.actionType,
      actorUid: 'admin-uid',
      actorRole: 'admin',
      timestamp: log.ms,
      expireAt: null,
      createdAt: log.ms,
      payload: { garageName: 'Garage Alpha', staffId: 'admin-uid', staffName: 'Admin', details: log.details }
    });
  }
  const ledger = [
    { id: 'cl-1', kind: 'paid_grant', amount: 10, balanceBefore: 0, balanceAfter: 10, occurredAt: '2026-11-01T09:00:00.000Z', entryId: 'e-1', paymentAmountEgp: 100, paymentConfirmed: true },
    { id: 'cl-2', kind: 'regular_entry_debit', amount: 1, balanceBefore: 10, balanceAfter: 9, occurredAt: '2026-11-02T09:00:00.000Z', entryId: 'e-2', paymentAmountEgp: null, paymentConfirmed: false },
    { id: 'cl-3', kind: 'paid_grant', amount: 5, balanceBefore: 9, balanceAfter: 14, occurredAt: '2026-11-03T09:00:00.000Z', entryId: 'e-3', paymentAmountEgp: 50, paymentConfirmed: true }
  ];
  for (const row of ledger) {
    await insertLedgerEntry(db, {
      id: row.id,
      garageId: 'g1',
      garageName: 'Garage Alpha',
      kind: row.kind,
      amount: row.amount,
      balanceBefore: row.balanceBefore,
      balanceAfter: row.balanceAfter,
      actorUid: 'admin-uid',
      actorRole: 'admin',
      reason: 'test',
      occurredAt: row.occurredAt,
      idempotencyKey: `idem-${row.id}`,
      source: 'test',
      paymentConfirmed: row.paymentConfirmed,
      paymentAmountEgp: row.paymentAmountEgp,
      referredGarageId: null,
      createdAt: T0,
      extra: { entryId: row.entryId }
    });
  }
}

function expectCursorParity(fsValue: unknown, d1Value: unknown) {
  if (fsValue === null || fsValue === undefined) {
    expect(d1Value ?? null).toBeNull();
    return;
  }
  const fsCursor = decodeCursorPayload(String(fsValue));
  const d1Cursor = decodeCursorPayload(String(d1Value));
  expect(d1Cursor).toEqual({ ...fsCursor, expiresAt: d1Cursor.expiresAt });
}

function stripVolatile(body: any): any {
  if (body?.data?.summary?.rebuiltAt !== undefined) {
    const { rebuiltAt, ...summary } = body.data.summary;
    expect(typeof rebuiltAt).toBe('string');
    return { ...body, data: { ...body.data, summary } };
  }
  return body;
}

describe('Phase 3 PR 6 — dual-backend read parity (garage-scoped doors)', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
  });

  it('GET /api/garages/:id returns identical full docs', async () => {
    seedFirestoreGarages();
    const fs = await (await adminGet('/api/garages/g1')).json();
    expect(fs.success).toBe(true);
    expect(fs.garage.name).toBe('Garage Alpha');

    const db = createTestD1();
    await seedD1All(db);
    d1State.db = db;
    const d1 = await (await adminGet('/api/garages/g1')).json();
    expect(d1).toEqual(fs);

    const fsMiss = await (await adminGet('/api/garages/nope')).json();
    const d1Miss = await (await adminGet('/api/garages/nope')).json();
    expect(d1Miss).toEqual(fsMiss);
    expect(fsMiss.error).toBe('GARAGE_NOT_FOUND');
  });

  it('GET /api/garages pages identically with the maintained carsInside override', async () => {
    seedFirestoreGarages();
    const fsPage1 = await (await adminGet('/api/garages?limit=2')).json();
    expect(fsPage1.garages.map((g: any) => g.id)).toEqual(['g3', 'g2']);
    const fsPage2 = await (await adminGet(`/api/garages?limit=2&cursor=${fsPage1.nextCursor}`)).json();
    expect(fsPage2.garages.map((g: any) => g.id)).toEqual(['g1']);
    expect(fsPage2.hasMore).toBe(false);

    const db = createTestD1();
    await seedD1All(db);
    d1State.db = db;
    const d1Page1 = await (await adminGet('/api/garages?limit=2')).json();
    expect(d1Page1.garages.map((g: any) => g.id)).toEqual(['g3', 'g2']);
    expect(d1Page1).toEqual({ ...fsPage1, nextCursor: d1Page1.nextCursor });
    expectCursorParity(fsPage1.nextCursor, d1Page1.nextCursor);
    const d1Page2 = await (await adminGet(`/api/garages?limit=2&cursor=${d1Page1.nextCursor}`)).json();
    expect(d1Page2).toEqual(fsPage2);
    expect(d1Page2.garages[0].carsInside).toBe(5);
    expect(fsPage2.garages[0].carsInside).toBe(5);
  });

  it('GET /api/garages?q= search mode returns identical results', async () => {
    seedFirestoreGarages();
    const fsPhone = await (await adminGet('/api/garages?q=0101')).json();
    expect(fsPhone.garages.map((g: any) => g.id)).toEqual(['g3', 'g1']);
    const namePrefix = normalizeArabicNameKey('Garage Alpha');
    const fsName = await (await adminGet(`/api/garages?q=${encodeURIComponent(namePrefix)}`)).json();
    expect(fsName.garages.map((g: any) => g.id)).toEqual(['g1']);

    const db = createTestD1();
    await seedD1All(db);
    d1State.db = db;
    const d1Phone = await (await adminGet('/api/garages?q=0101')).json();
    expect(d1Phone).toEqual(fsPhone);
    const d1Name = await (await adminGet(`/api/garages?q=${encodeURIComponent(namePrefix)}`)).json();
    expect(d1Name).toEqual(fsName);
  });

  it('GET /api/garages/:id/dashboard-summary matches, 404s identically when not ready', async () => {
    seedFirestoreGarages();
    const fs = await (await adminGet('/api/garages/g1/dashboard-summary')).json();
    expect(fs.success).toBe(true);
    const fsMiss = await (await adminGet('/api/garages/g3/dashboard-summary')).json();
    expect(fsMiss.error).toBe('DASHBOARD_SUMMARY_NOT_READY');

    const db = createTestD1();
    await seedD1All(db);
    d1State.db = db;
    const d1 = await (await adminGet('/api/garages/g1/dashboard-summary')).json();
    expect(stripVolatile(d1)).toEqual(stripVolatile(fs));
    const d1Miss = await (await adminGet('/api/garages/g3/dashboard-summary')).json();
    expect(d1Miss).toEqual(fsMiss);
  });

  it('report doors: today-stats, monthly-revenue, day-counts, day-logs all match', async () => {
    seedFirestoreGarages();
    seedFirestoreLogsAndLedger();
    const fsToday = await (await adminGet('/api/garages/g1/reports/today-stats')).json();
    const fsMonthly = await (await adminGet('/api/garages/g1/reports/monthly-revenue')).json();
    const yesterday = getCairoDateKey(new Date(getCairoDayBounds(TODAY).start.getTime() - 86400000));
    const fsCounts = await (await adminGet(`/api/garages/g1/reports/day-counts?days=${TODAY},${yesterday}`)).json();
    const fsLatest = await (await adminGet('/api/garages/g1/reports/day-logs?dateId=' + TODAY)).json();
    const fsAll1 = await (await adminGet(`/api/garages/g1/reports/day-logs?dateId=${TODAY}&mode=all&limit=2`)).json();
    const fsAll2 = await (await adminGet(`/api/garages/g1/reports/day-logs?dateId=${TODAY}&mode=all&limit=2&cursor=${fsAll1.data.nextCursor}`)).json();

    const db = createTestD1();
    await seedD1All(db);
    d1State.db = db;
    const d1Today = await (await adminGet('/api/garages/g1/reports/today-stats')).json();
    expect(d1Today).toEqual(fsToday);
    const d1Monthly = await (await adminGet('/api/garages/g1/reports/monthly-revenue')).json();
    expect(d1Monthly).toEqual(fsMonthly);
    const d1Counts = await (await adminGet(`/api/garages/g1/reports/day-counts?days=${TODAY},${yesterday}`)).json();
    expect(d1Counts).toEqual(fsCounts);
    const d1Latest = await (await adminGet('/api/garages/g1/reports/day-logs?dateId=' + TODAY)).json();
    expect(d1Latest).toEqual(fsLatest);
    const d1All1 = await (await adminGet(`/api/garages/g1/reports/day-logs?dateId=${TODAY}&mode=all&limit=2`)).json();
    expect({ ...d1All1, data: { ...d1All1.data, nextCursor: null } })
      .toEqual({ ...fsAll1, data: { ...fsAll1.data, nextCursor: null } });
    expectCursorParity(fsAll1.data.nextCursor, d1All1.data.nextCursor);
    const d1All2 = await (await adminGet(`/api/garages/g1/reports/day-logs?dateId=${TODAY}&mode=all&limit=2&cursor=${d1All1.data.nextCursor}`)).json();
    expect(d1All2).toEqual(fsAll2);
  });

  it('subscriber doors: pages, by-plate (hit and miss), credit-grant-logs/latest', async () => {
    seedFirestoreGarages();
    seedFirestoreLogsAndLedger();
    const fsPage1 = await (await adminGet('/api/garages/g1/subscribers?limit=2')).json();
    expect(fsPage1.data.subscribers.map((s: any) => s.id)).toEqual(['sub-3', 'sub-2']);
    const fsPage2 = await (await adminGet(`/api/garages/g1/subscribers?limit=2&cursor=${fsPage1.data.nextCursor}`)).json();
    expect(fsPage2.data.subscribers.map((s: any) => s.id)).toEqual(['sub-1']);
    const fsHit = await (await adminGet('/api/garages/g1/subscribers/by-plate?plate=ABC%20123')).json();
    const fsMissPlate = await (await adminGet('/api/garages/g1/subscribers/by-plate?plate=ZZZ')).json();
    const fsGrant = await (await adminGet('/api/garages/g1/credit-grant-logs/latest')).json();

    const db = createTestD1();
    await seedD1All(db);
    d1State.db = db;
    const d1Page1 = await (await adminGet('/api/garages/g1/subscribers?limit=2')).json();
    expect({ ...d1Page1, data: { ...d1Page1.data, nextCursor: null } })
      .toEqual({ ...fsPage1, data: { ...fsPage1.data, nextCursor: null } });
    expectCursorParity(fsPage1.data.nextCursor, d1Page1.data.nextCursor);
    const d1Page2 = await (await adminGet(`/api/garages/g1/subscribers?limit=2&cursor=${d1Page1.data.nextCursor}`)).json();
    expect(d1Page2).toEqual(fsPage2);
    const d1Hit = await (await adminGet('/api/garages/g1/subscribers/by-plate?plate=ABC%20123')).json();
    expect(d1Hit).toEqual(fsHit);
    const d1MissPlate = await (await adminGet('/api/garages/g1/subscribers/by-plate?plate=ZZZ')).json();
    expect(d1MissPlate).toEqual(fsMissPlate);
    const d1Grant = await (await adminGet('/api/garages/g1/credit-grant-logs/latest')).json();
    expect(d1Grant).toEqual(fsGrant);
  });

  it('vehicle doors: inside, by-plate (hit and miss), day history', async () => {
    seedFirestoreGarages();
    seedFirestoreLogsAndLedger();
    const { start } = getCairoDayBounds(TODAY);
    const vehicles = [
      { id: 'ABC 123', status: 'inside', entryMs: start.getTime() + 30000, exitMs: null, cost: null, isSubscriber: true, debit: { creditsUsed: 0 } },
      { id: 'XYZ 999', status: 'inside', entryMs: start.getTime() + 90000, exitMs: null, cost: null, isSubscriber: false, debit: null },
      { id: 'OLD 001', status: 'exited', entryMs: start.getTime() - 60000, exitMs: start.getTime() + 120000, cost: 10, isSubscriber: false, debit: null }
    ];
    const vehicleDoc = (v: (typeof vehicles)[number]) => ({
      garageId: 'g1',
      plate: v.id,
      plateNumber: v.id.replace(/\s+/g, ''),
      plateNumberRaw: v.id,
      type: 'car',
      status: v.status,
      isSubscriber: v.isSubscriber,
      entryTime: new Date(v.entryMs),
      exitTime: v.exitMs === null ? null : new Date(v.exitMs),
      totalCost: v.cost,
      staffId: 'admin-uid',
      staffName: 'Admin',
      enteredByUid: 'admin-uid',
      enteredByEntityId: 'auth_pin',
      enteredByRole: 'admin',
      operationId: `op-${v.id}`,
      operationVersion: 1,
      ...(v.debit ? { creditDebit: v.debit } : {})
    });
    for (const v of vehicles) mockDb.seed(`garages/g1/vehicles/${v.id}`, vehicleDoc(v));
    const fsInside = await (await adminGet('/api/vehicles/inside?garageId=g1')).json();
    expect(fsInside.vehicles.map((v: any) => v.id)).toEqual(['XYZ 999', 'ABC 123']);
    expect(fsInside.count).toBe(2);
    expect(fsInside.truncated).toBe(false);
    const fsPlate = await (await adminGet('/api/vehicles/by-plate?garageId=g1&plate=ABC%20123')).json();
    const fsPlateMiss = await (await adminGet('/api/vehicles/by-plate?garageId=g1&plate=NOPE')).json();
    const fsHistory = await (await adminGet('/api/vehicles/history?garageId=g1&limit=3')).json();
    expect(fsHistory.logs.map((l: any) => l.id)).toEqual(['log-credit', 'log-3', 'log-2']);

    const db = createTestD1();
    await seedD1All(db);
    for (const v of vehicles) {
      const doc = vehicleDoc(v);
      await db.prepare(
        `INSERT INTO vehicles (garageId, id, plate, plateNumber, plateNumberRaw, type, status, isSubscriber,
           entryTime, exitTime, totalCost, staffId, staffName, enteredByUid, enteredByEntityId, enteredByRole,
           operationId, operationVersion, creditDebitJson)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        'g1', v.id, doc.plate, doc.plateNumber, doc.plateNumberRaw, doc.type, v.status, v.isSubscriber ? 1 : 0,
        v.entryMs, v.exitMs, v.cost, 'admin-uid', 'Admin', 'admin-uid', 'auth_pin', 'admin',
        doc.operationId, 1, v.debit ? JSON.stringify(v.debit) : null
      ).run();
    }
    d1State.db = db;
    const d1Inside = await (await adminGet('/api/vehicles/inside?garageId=g1')).json();
    expect(d1Inside).toEqual(fsInside);
    const d1Plate = await (await adminGet('/api/vehicles/by-plate?garageId=g1&plate=ABC%20123')).json();
    expect(d1Plate).toEqual(fsPlate);
    const d1PlateMiss = await (await adminGet('/api/vehicles/by-plate?garageId=g1&plate=NOPE')).json();
    expect(d1PlateMiss).toEqual(fsPlateMiss);
    const d1History = await (await adminGet('/api/vehicles/history?garageId=g1&limit=3')).json();
    expect(d1History).toEqual(fsHistory);
  });

  it('GET /api/garages/:id/credit-ledger pages identically for admins, with kind filter', async () => {
    seedFirestoreGarages();
    seedFirestoreLogsAndLedger();
    const fsPage1 = await (await adminGet('/api/garages/g1/credit-ledger?limit=2')).json();
    expect(fsPage1.data.map((r: any) => r.id)).toEqual(['cl-3', 'cl-2']);
    const fsPage2 = await (await adminGet(`/api/garages/g1/credit-ledger?limit=2&cursor=${fsPage1.nextCursor}`)).json();
    expect(fsPage2.data.map((r: any) => r.id)).toEqual(['cl-1']);
    expect(fsPage1.data[0].paymentAmountEgp).toBe(50);
    const fsGrants = await (await adminGet('/api/garages/g1/credit-ledger?kind=paid_grant')).json();
    expect(fsGrants.data.map((r: any) => r.id)).toEqual(['cl-3', 'cl-1']);

    const db = createTestD1();
    await seedD1All(db);
    d1State.db = db;
    const d1Page1 = await (await adminGet('/api/garages/g1/credit-ledger?limit=2')).json();
    expect({ ...d1Page1, nextCursor: null }).toEqual({ ...fsPage1, nextCursor: null });
    expectCursorParity(fsPage1.nextCursor, d1Page1.nextCursor);
    const d1Page2 = await (await adminGet(`/api/garages/g1/credit-ledger?limit=2&cursor=${d1Page1.nextCursor}`)).json();
    expect(d1Page2).toEqual(fsPage2);
    const d1Grants = await (await adminGet('/api/garages/g1/credit-ledger?kind=paid_grant')).json();
    expect(d1Grants).toEqual(fsGrants);
  });
});
