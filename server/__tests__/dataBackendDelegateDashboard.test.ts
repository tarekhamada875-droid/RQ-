/**
 * Phase 3 completion — dual-backend parity for the delegate dashboard
 * (financialRoutes Handler 7: GET /api/delegates/dashboard and
 * GET /api/delegate/commission-earnings).
 *
 * The same scenario is seeded against Firestore (MockFirestore) and D1
 * (TestD1), then the same requests run through the same app instance with
 * only DATA_BACKEND/DB differing. Responses must be identical.
 */
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MockFirestore, mockAdminAuth, installDefaultWorkerTestSessionHeaders } from '../workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../workerTestD1';
import { createTestD1 } from '../db/testD1';
import { insertDelegate } from '../db/repos/delegates';
import { insertGarage } from '../db/repos/garages';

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

const delegateFetch = (path: string) => api.fetch(new Request(`http://localhost${path}`, {
  headers: { Authorization: 'Bearer valid-delegate-token-delegate-a' }
}), workerEnv);

const T0 = new Date('2026-12-01T10:00:00.000Z').getTime();

/** Firestore field name -> D1 column value contract for every delegates column. */
const DELEGATE_COLUMN_DEFAULTS: Record<string, unknown> = {
  name: null, phone: null, status: null,
  totalCommissionEarned: null, totalRechargedAmount: null, lastSettledAt: null,
  currentSessionId: null, activeSessionIds: []
};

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

const DELEGATE_OVERRIDES = {
  name: 'مندوب تجربة',
  phone: '01000000001',
  totalCommissionEarned: 0,
  totalRechargedAmount: 0,
  currentSessionId: 'test-active-delegate',
  activeSessionIds: ['test-active-delegate'],
  createdAt: new Date(T0),
  updatedAt: new Date(T0)
};

const GARAGE_OVERRIDES: Array<Record<string, unknown>> = [
  { id: 'g-created-1', name: 'جراج أ', status: 'active', createdByDelegateId: 'delegate-a', createdAt: new Date(T0), updatedAt: new Date(T0) },
  { id: 'g-created-2', name: 'جراج ب', status: 'active', createdByDelegateId: 'delegate-a', createdAt: new Date(T0 + 2000), updatedAt: new Date(T0 + 2000) },
  { id: 'g-referred-1', name: 'جراج ج', status: 'active', referrerId: 'delegate-a', createdAt: new Date(T0 + 4000), updatedAt: new Date(T0 + 4000) },
  { id: 'g-other', name: 'جراج د', status: 'active', createdByDelegateId: 'delegate-b', createdAt: new Date(T0 + 6000), updatedAt: new Date(T0 + 6000) }
];

function seedFirestore() {
  mockDb.seed('delegates/delegate-a', { ...DELEGATE_COLUMN_DEFAULTS, ...DELEGATE_OVERRIDES });
  for (const g of GARAGE_OVERRIDES) {
    const { id, ...fields } = g;
    mockDb.seed(`garages/${id}`, { ...GARAGE_COLUMN_DEFAULTS, ...fields });
  }
}

async function seedD1(db: NonNullable<D1BackendTestState['db']>) {
  await insertDelegate(db, {
    id: 'delegate-a',
    name: DELEGATE_OVERRIDES.name,
    phone: DELEGATE_OVERRIDES.phone,
    status: null,
    totalCommissionEarned: 0,
    totalRechargedAmount: 0,
    currentSessionId: DELEGATE_OVERRIDES.currentSessionId,
    activeSessionIds: DELEGATE_OVERRIDES.activeSessionIds,
    createdAt: T0,
    updatedAt: T0
  });
  for (const g of GARAGE_OVERRIDES) {
    await insertGarage(db, {
      id: String(g.id),
      name: g.name as string,
      status: g.status as string,
      createdByDelegateId: (g.createdByDelegateId as string) ?? null,
      referrerId: (g.referrerId as string) ?? null,
      createdAt: (g.createdAt as Date).getTime(),
      updatedAt: (g.updatedAt as Date).getTime()
    });
  }
}

describe('Phase 3 completion — dual-backend delegate dashboard parity', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
  });

  it('serves the merged dashboard identically on both backends', async () => {
    seedFirestore();
    const fsRes = await (await delegateFetch('/api/delegates/dashboard')).json();

    const db = createTestD1();
    await seedD1(db);
    d1State.db = db;
    const d1Res = await (await delegateFetch('/api/delegates/dashboard')).json();

    expect(d1Res).toEqual(fsRes);
    expect(fsRes.success).toBe(true);
    expect(fsRes.delegate).toMatchObject({ id: 'delegate-a', name: 'مندوب تجربة' });
    expect(fsRes.garages.map((g: any) => g.id).sort()).toEqual(['g-created-1', 'g-created-2', 'g-referred-1']);
  });

  it('serves a paged section identically, cursor included', async () => {
    seedFirestore();
    const fsPage1 = await (await delegateFetch('/api/delegates/dashboard?section=createdGarages&limit=1')).json();
    const fsPage2 = await (await delegateFetch(`/api/delegates/dashboard?section=createdGarages&limit=1&cursor=${fsPage1.nextCursor}`)).json();

    const db = createTestD1();
    await seedD1(db);
    d1State.db = db;
    const d1Page1 = await (await delegateFetch('/api/delegates/dashboard?section=createdGarages&limit=1')).json();
    const d1Page2 = await (await delegateFetch(`/api/delegates/dashboard?section=createdGarages&limit=1&cursor=${d1Page1.nextCursor}`)).json();

    expect(fsPage1.garages.map((g: any) => g.id)).toEqual(['g-created-2']);
    expect(fsPage2.garages.map((g: any) => g.id)).toEqual(['g-created-1']);
    // Opaque page cursors embed a TTL — compare their payload shape, not their bytes.
    const stripCursorTtl = (res: any) => ({
      ...res,
      nextCursor: res.nextCursor === null ? null : 'cursor',
      pagination: JSON.parse(JSON.stringify(res.pagination).replace(/"nextCursor":"[^"]+"/g, '"nextCursor":"cursor"'))
    });
    expect(stripCursorTtl(d1Page1)).toEqual(stripCursorTtl(fsPage1));
    expect(stripCursorTtl(d1Page2)).toEqual(stripCursorTtl(fsPage2));
    expect(d1Page2.hasMore).toBe(false);
  });

  it('skips the delegate read with includeDelegate=false identically', async () => {
    seedFirestore();
    const fsRes = await (await delegateFetch('/api/delegates/dashboard?includeDelegate=false')).json();

    const db = createTestD1();
    await seedD1(db);
    d1State.db = db;
    const d1Res = await (await delegateFetch('/api/delegates/dashboard?includeDelegate=false')).json();

    expect(d1Res).toEqual(fsRes);
    expect(fsRes.delegate).toBeNull();
  });
});
