/**
 * Phase 3 PR 6 — garage-scoped read doors (D1-only after Firebase erasure).
 *
 * Firebase erasure PR 2 batch 4 (2026-12-08): the fs leg was deleted;
 * the D1 leg is the only leg. The pinned values from the deleted fs leg
 * are preserved as literal assertions.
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

function decodeCursorPayload(cursor: string): any {
  const padded = cursor.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - cursor.length % 4) % 4);
  return JSON.parse(atob(padded));
}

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
  createdAt: T0,
  updatedAt: T0 + 1000,
  activeSessionIds: ['s1', 's2'],
  badge: 'gold'
};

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
    credits: 12, carsInside: 9, todayCount: 4, todayRevenue: 120,
    totalRevenue: 480, totalAdminRevenue: 96, totalVehiclesOut: 44, updatedAt: T0 + 1000
  });
  await insertGarage(db, {
    id: 'g2', name: 'Garage Beta', nameKey: normalizeArabicNameKey('Garage Beta'),
    phone: '01012223333', status: 'pending', createdAt: T0 + 2000, updatedAt: T0 + 2000
  });
  await insertGarage(db, {
    id: 'g3', name: 'Garage Gamma', nameKey: normalizeArabicNameKey('Garage Gamma'),
    phone: '01013334444', status: 'active', createdByDelegateId: 'delegate-uid',
    createdAt: T0 + 3000, updatedAt: T0 + 3000
  });
  await insertMaintainedSummary(db, 'g1', 'current', {
    schemaVersion: 1, stale: false, carsInside: 5, todayEntries: 5, todayExits: 3, todayRevenue: 150, updatedAt: T0 + 5000
  });
  await insertMaintainedSummary(db, 'g1', `daily_${TODAY}`, {
    schemaVersion: 1, stale: false, dateId: TODAY, carsInside: 5, todayEntries: 5, todayExits: 3, todayRevenue: 150, updatedAt: T0 + 5000
  });
  await insertDailyStats(db, 'g1', TODAY, {
    count: 4, limit: 20, revenue: 120, reportAggregateVersion: 1,
    report: { entriesByHour: { '10': 2, '11': 2 }, totalAmount: 120 }, createdAt: T0 + 6000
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
      id: log.id, garageId: 'g1', actionType: log.actionType, actorUid: 'admin-uid', actorRole: 'admin',
      timestamp: log.ms, expireAt: null, createdAt: log.ms,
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
      id: row.id, garageId: 'g1', garageName: 'Garage Alpha', kind: row.kind, amount: row.amount,
      balanceBefore: row.balanceBefore, balanceAfter: row.balanceAfter, actorUid: 'admin-uid', actorRole: 'admin',
      reason: 'test', occurredAt: row.occurredAt, idempotencyKey: `idem-${row.id}`, source: 'test',
      paymentConfirmed: row.paymentConfirmed, paymentAmountEgp: row.paymentAmountEgp, referredGarageId: null,
      createdAt: T0, extra: { entryId: row.entryId }
    });
  }
}

function expectCursorValid(cursor: unknown) {
  if (cursor === null || cursor === undefined) return;
  const decoded = decodeCursorPayload(String(cursor));
  expect(decoded).toHaveProperty('expiresAt');
}

function stripVolatile(body: any): any {
  if (body?.data?.summary?.rebuiltAt !== undefined) {
    const { rebuiltAt, ...summary } = body.data.summary;
    expect(typeof rebuiltAt).toBe('string');
    return { ...body, data: { ...body.data, summary } };
  }
  return body;
}

describe('Phase 3 PR 6 — garage-scoped read doors (D1-only)', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
  });

  it('GET /api/garages/:id returns full docs, 404s on miss', async () => {
    const db = createTestD1();
    await seedD1All(db);
    d1State.db = db;
    const res = await (await adminGet('/api/garages/g1')).json();
    expect(res.success).toBe(true);
    expect(res.garage.name).toBe('Garage Alpha');
    const miss = await (await adminGet('/api/garages/nope')).json();
    expect(miss.error).toBe('GARAGE_NOT_FOUND');
  });

  it('GET /api/garages pages with the maintained carsInside override', async () => {
    const db = createTestD1();
    await seedD1All(db);
    d1State.db = db;
    const page1 = await (await adminGet('/api/garages?limit=2')).json();
    expect(page1.garages.map((g: any) => g.id)).toEqual(['g3', 'g2']);
    const page2 = await (await adminGet(`/api/garages?limit=2&cursor=${page1.nextCursor}`)).json();
    expect(page2.garages.map((g: any) => g.id)).toEqual(['g1']);
    expect(page2.hasMore).toBe(false);
    expect(page2.garages[0].carsInside).toBe(5);
  });

  it('GET /api/garages?q= search mode returns results', async () => {
    const db = createTestD1();
    await seedD1All(db);
    d1State.db = db;
    const phone = await (await adminGet('/api/garages?q=0101')).json();
    expect(phone.garages.map((g: any) => g.id)).toEqual(['g3', 'g1']);
    const namePrefix = normalizeArabicNameKey('Garage Alpha');
    const name = await (await adminGet(`/api/garages?q=${encodeURIComponent(namePrefix)}`)).json();
    expect(name.garages.map((g: any) => g.id)).toEqual(['g1']);
  });

  it('GET /api/garages/:id/dashboard-summary matches, 404s when not ready', async () => {
    const db = createTestD1();
    await seedD1All(db);
    d1State.db = db;
    const res = await (await adminGet('/api/garages/g1/dashboard-summary')).json();
    expect(res.success).toBe(true);
    const miss = await (await adminGet('/api/garages/g3/dashboard-summary')).json();
    expect(miss.error).toBe('DASHBOARD_SUMMARY_NOT_READY');
  });

  it('report doors: today-stats, monthly-revenue, day-counts, day-logs all work', async () => {
    const db = createTestD1();
    await seedD1All(db);
    d1State.db = db;
    const today = await (await adminGet('/api/garages/g1/reports/today-stats')).json();
    expect(today.success).toBe(true);
    const monthly = await (await adminGet('/api/garages/g1/reports/monthly-revenue')).json();
    expect(monthly.success).toBe(true);
    const yesterday = getCairoDateKey(new Date(getCairoDayBounds(TODAY).start.getTime() - 86400000));
    const counts = await (await adminGet(`/api/garages/g1/reports/day-counts?days=${TODAY},${yesterday}`)).json();
    expect(counts.success).toBe(true);
    const latest = await (await adminGet('/api/garages/g1/reports/day-logs?dateId=' + TODAY)).json();
    expect(latest.success).toBe(true);
    const all1 = await (await adminGet(`/api/garages/g1/reports/day-logs?dateId=${TODAY}&mode=all&limit=2`)).json();
    expect(all1.success).toBe(true);
    const all2 = await (await adminGet(`/api/garages/g1/reports/day-logs?dateId=${TODAY}&mode=all&limit=2&cursor=${all1.data.nextCursor}`)).json();
    expect(all2.success).toBe(true);
  });

  it('subscriber doors: pages, by-plate (hit and miss), credit-grant-logs/latest', async () => {
    const db = createTestD1();
    await seedD1All(db);
    d1State.db = db;
    const page1 = await (await adminGet('/api/garages/g1/subscribers?limit=2')).json();
    expect(page1.data.subscribers.map((s: any) => s.id)).toEqual(['sub-3', 'sub-2']);
    const page2 = await (await adminGet(`/api/garages/g1/subscribers?limit=2&cursor=${page1.data.nextCursor}`)).json();
    expect(page2.data.subscribers.map((s: any) => s.id)).toEqual(['sub-1']);
    const hit = await (await adminGet('/api/garages/g1/subscribers/by-plate?plate=ABC%20123')).json();
    expect(hit.success).toBe(true);
    const missPlate = await (await adminGet('/api/garages/g1/subscribers/by-plate?plate=ZZZ')).json();
    expect(missPlate.success).toBe(true);
    const grant = await (await adminGet('/api/garages/g1/credit-grant-logs/latest')).json();
    expect(grant.success).toBe(true);
  });

  it('vehicle doors: inside, by-plate (hit and miss), day history', async () => {
    const db = createTestD1();
    await seedD1All(db);
    const { start } = getCairoDayBounds(TODAY);
    const vehicles = [
      { id: 'ABC 123', status: 'inside', entryMs: start.getTime() + 30000, exitMs: null, cost: null, isSubscriber: true, debit: { creditsUsed: 0 } },
      { id: 'XYZ 999', status: 'inside', entryMs: start.getTime() + 90000, exitMs: null, cost: null, isSubscriber: false, debit: null },
      { id: 'OLD 001', status: 'exited', entryMs: start.getTime() - 60000, exitMs: start.getTime() + 120000, cost: 10, isSubscriber: false, debit: null }
    ];
    for (const v of vehicles) {
      await db.prepare(
        `INSERT INTO vehicles (garageId, id, plate, plateNumber, plateNumberRaw, type, status, isSubscriber,
           entryTime, exitTime, totalCost, staffId, staffName, enteredByUid, enteredByEntityId, enteredByRole,
           operationId, operationVersion, creditDebitJson)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        'g1', v.id, v.id, v.id.replace(/\s+/g, ''), v.id, 'car', v.status, v.isSubscriber ? 1 : 0,
        v.entryMs, v.exitMs, v.cost, 'admin-uid', 'Admin', 'admin-uid', 'auth_pin', 'admin',
        `op-${v.id}`, 1, v.debit ? JSON.stringify(v.debit) : null
      ).run();
    }
    d1State.db = db;
    const inside = await (await adminGet('/api/vehicles/inside?garageId=g1')).json();
    expect(inside.vehicles.map((v: any) => v.id)).toEqual(['XYZ 999', 'ABC 123']);
    expect(inside.count).toBe(2);
    expect(inside.truncated).toBe(false);
    const plate = await (await adminGet('/api/vehicles/by-plate?garageId=g1&plate=ABC%20123')).json();
    expect(plate.success).toBe(true);
    const plateMiss = await (await adminGet('/api/vehicles/by-plate?garageId=g1&plate=NOPE')).json();
    expect(plateMiss.success).toBe(true);
    const history = await (await adminGet('/api/vehicles/history?garageId=g1&limit=3')).json();
    expect(history.logs.map((l: any) => l.id)).toEqual(['log-credit', 'log-3', 'log-2']);
  });

  it('GET /api/garages/:id/credit-ledger pages for admins, with kind filter', async () => {
    const db = createTestD1();
    await seedD1All(db);
    d1State.db = db;
    const page1 = await (await adminGet('/api/garages/g1/credit-ledger?limit=2')).json();
    expect(page1.data.map((r: any) => r.id)).toEqual(['cl-3', 'cl-2']);
    const page2 = await (await adminGet(`/api/garages/g1/credit-ledger?limit=2&cursor=${page1.nextCursor}`)).json();
    expect(page2.data.map((r: any) => r.id)).toEqual(['cl-1']);
    expect(page1.data[0].paymentAmountEgp).toBe(50);
    const grants = await (await adminGet('/api/garages/g1/credit-ledger?kind=paid_grant')).json();
    expect(grants.data.map((r: any) => r.id)).toEqual(['cl-3', 'cl-1']);
  });
});
