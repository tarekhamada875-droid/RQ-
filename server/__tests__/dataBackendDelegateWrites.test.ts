/**
 * Phase 3 PR 7 — dual-backend parity for the delegate write routes and the
 * per-garage credit-rate route.
 *
 * The same scenario is seeded against Firestore (MockFirestore) and D1
 * (TestD1), then the same requests run through the same app instance with
 * only DATA_BACKEND/DB differing. Responses must be identical — the
 * existing route tests encode the owner's contract; these tests pin the
 * D1 port to the same bytes.
 */
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MockFirestore, mockAdminAuth, installDefaultWorkerTestSessionHeaders } from '../workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../workerTestD1';
import { createTestD1 } from '../db/testD1';
import { insertDelegate } from '../db/repos/delegates';
import { insertGarage, getGarageDoc } from '../db/repos/garages';
import { saveEntityPinD1 } from '../db/writePort/pinRepo';
import { hashPinWithUniqueSalt, computeLookupHash } from '../pinCrypto';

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

const T0 = new Date('2026-12-01T10:00:00.000Z').getTime();
const GRACE_MS = 5 * 60 * 1000;

interface DelegatePinSeed {
  id: string;
  name: string;
  phone: string;
  pin: string;
  totalRechargedAmount?: number;
  backdateReservation?: boolean;
}

function seedFirestoreDelegates(seeds: DelegatePinSeed[]) {
  for (const s of seeds) {
    mockDb.seed(`delegates/${s.id}`, {
      name: s.name,
      phone: s.phone,
      totalCommissionEarned: 0,
      totalRechargedAmount: s.totalRechargedAmount ?? 0,
      createdAt: new Date(T0)
    });
    const lookupHash = computeLookupHash(s.pin);
    const reservationUpdatedAt = s.backdateReservation ? new Date(T0 - GRACE_MS - 60_000) : new Date();
    mockDb.seed(`private_pins/${s.id}`, {
      pin: hashPinWithUniqueSalt(s.pin),
      pinLookupHash: lookupHash,
      entityType: 'delegates',
      entityId: s.id,
      updatedAt: reservationUpdatedAt
    });
    mockDb.seed(`pin_reservations/${lookupHash}`, {
      lookupHash,
      entityType: 'delegates',
      entityId: s.id,
      updatedAt: reservationUpdatedAt
    });
  }
}

async function seedD1Delegates(db: NonNullable<D1BackendTestState['db']>, seeds: DelegatePinSeed[]) {
  for (const s of seeds) {
    await insertDelegate(db, {
      id: s.id,
      name: s.name,
      phone: s.phone,
      status: null,
      totalCommissionEarned: 0,
      totalRechargedAmount: s.totalRechargedAmount ?? 0,
      createdAt: T0,
      updatedAt: T0
    });
    await saveEntityPinD1(db, 'delegates', s.id, s.pin);
    if (s.backdateReservation) {
      const lookupHash = computeLookupHash(s.pin);
      const old = T0 - GRACE_MS - 60_000;
      await db.prepare('UPDATE pin_reservations SET updatedAt = ? WHERE id = ?').bind(old, lookupHash).run();
      await db.prepare('UPDATE private_pins SET updatedAt = ? WHERE id = ?').bind(old, s.id).run();
    }
  }
}

describe('Phase 3 PR 7 — dual-backend delegate + credit-rate write parity', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
  });

  it('creates a delegate identically and rejects a taken PIN identically', async () => {
    seedFirestoreDelegates([{ id: 'del-existing', name: 'مندوب قائم', phone: '01000000001', pin: '11122' }]);
    const fsCreate = await (await authedFetch('POST', '/api/delegates/create', { name: 'مندوب جديد', phone: '01000000002', pin: '55667' })).json();
    expect(fsCreate.success).toBe(true);
    expect(typeof fsCreate.id).toBe('string');
    const fsList = await (await authedFetch('GET', '/api/admin/delegates')).json();
    const fsCreated = fsList.delegates.find((d: any) => d.phone === '01000000002');
    expect(fsCreated).toMatchObject({ name: 'مندوب جديد', totalCommissionEarned: 0, totalRechargedAmount: 0 });
    const fsTaken = await (await authedFetch('POST', '/api/delegates/create', { name: 'آخر', phone: '01000000003', pin: '55667' })).json();
    expect(fsTaken).toEqual({ success: false, error: 'PIN_ALREADY_TAKEN', takenBy: { name: 'مندوب جديد', role: 'مندوب شحن' } });

    const db = createTestD1();
    await seedD1Delegates(db, [{ id: 'del-existing', name: 'مندوب قائم', phone: '01000000001', pin: '11122' }]);
    d1State.db = db;
    const d1Create = await (await authedFetch('POST', '/api/delegates/create', { name: 'مندوب جديد', phone: '01000000002', pin: '55667' })).json();
    expect(d1Create.success).toBe(true);
    expect(typeof d1Create.id).toBe('string');
    const d1List = await (await authedFetch('GET', '/api/admin/delegates')).json();
    const d1Created = d1List.delegates.find((d: any) => d.phone === '01000000002');
    expect(d1Created).toMatchObject({ name: 'مندوب جديد', totalCommissionEarned: 0, totalRechargedAmount: 0 });
    const d1Taken = await (await authedFetch('POST', '/api/delegates/create', { name: 'آخر', phone: '01000000003', pin: '55667' })).json();
    expect(d1Taken).toEqual(fsTaken);
  });

  it('rotates a PIN past the grace window identically (permanent retirement)', async () => {
    const seeds: DelegatePinSeed[] = [{ id: 'del-1', name: 'مندوب دوران', phone: '01000000009', pin: '33344', backdateReservation: true }];
    seedFirestoreDelegates(seeds);
    const fsUpdate = await (await authedFetch('POST', '/api/delegates/update', { id: 'del-1', pin: '99887' })).json();
    expect(fsUpdate).toEqual({ success: true });
    const fsRetired = await (await authedFetch('POST', '/api/delegates/create', { name: 'مندوب بديل', phone: '01500000000', pin: '33344' })).json();
    expect(fsRetired).toEqual({ success: false, error: 'PIN_ALREADY_TAKEN', takenBy: { name: 'رمز مستخدم سابقاً', role: 'رمز مستخدم سابقاً' } });
    const fsMissing = await (await authedFetch('POST', '/api/delegates/update', { id: 'nope', name: 'x' })).json();
    expect(fsMissing).toEqual({ success: false, error: 'DELEGATE_NOT_FOUND' });

    const db = createTestD1();
    await seedD1Delegates(db, seeds);
    d1State.db = db;
    const d1Update = await (await authedFetch('POST', '/api/delegates/update', { id: 'del-1', pin: '99887' })).json();
    expect(d1Update).toEqual(fsUpdate);
    const d1Retired = await (await authedFetch('POST', '/api/delegates/create', { name: 'مندوب بديل', phone: '01500000000', pin: '33344' })).json();
    expect(d1Retired).toEqual(fsRetired);
    const d1Missing = await (await authedFetch('POST', '/api/delegates/update', { id: 'nope', name: 'x' })).json();
    expect(d1Missing).toEqual(fsMissing);
  });

  it('enforces the unsettled-commission delete fence identically', async () => {
    const seeds: DelegatePinSeed[] = [
      { id: 'del-unsettled', name: 'مندوب له رصيد', phone: '01000000011', pin: '12121', totalRechargedAmount: 250 },
      { id: 'del-clean', name: 'مندوب نظيف', phone: '01000000012', pin: '13131', totalRechargedAmount: 0 }
    ];
    seedFirestoreDelegates(seeds);
    const fsUnsettled = await (await authedFetch('POST', '/api/delegates/delete', { id: 'del-unsettled' })).json();
    expect(fsUnsettled).toEqual({ success: false, error: 'DELEGATE_HAS_UNSETTLED_COMMISSION', unsettledCycleTotal: 250 });
    const fsDelete = await (await authedFetch('POST', '/api/delegates/delete', { id: 'del-clean' })).json();
    expect(fsDelete).toEqual({ success: true });
    const fsGone = await (await authedFetch('POST', '/api/delegates/delete', { id: 'del-clean' })).json();
    expect(fsGone).toEqual({ success: false, error: 'DELEGATE_NOT_FOUND' });

    const db = createTestD1();
    await seedD1Delegates(db, seeds);
    d1State.db = db;
    const d1Unsettled = await (await authedFetch('POST', '/api/delegates/delete', { id: 'del-unsettled' })).json();
    expect(d1Unsettled).toEqual(fsUnsettled);
    const d1Delete = await (await authedFetch('POST', '/api/delegates/delete', { id: 'del-clean' })).json();
    expect(d1Delete).toEqual(fsDelete);
    const d1Gone = await (await authedFetch('POST', '/api/delegates/delete', { id: 'del-clean' })).json();
    expect(d1Gone).toEqual(fsGone);
  });

  it('sets and clears a per-garage credit rate identically', async () => {
    mockDb.seed('garages/g1', { name: 'Garage One', billingModel: 'prepaid_credits' });
    mockDb.seed('garages/g2', { name: 'Garage Two', billingModel: 'per_car' });
    const fsSet = await (await authedFetch('POST', '/api/garages/g1/credit-rate', { egpPerCredit: 3.5 })).json();
    expect(fsSet.success).toBe(true);
    expect(fsSet.cleared).toBe(false);
    expect(fsSet.egpPerCredit).toBe(3.5);
    expect(typeof fsSet.creditRate).toBe('number');
    const fsClear = await (await authedFetch('POST', '/api/garages/g1/credit-rate', { clear: true })).json();
    expect(fsClear).toEqual({ success: true, cleared: true });
    const fsNotPrepaid = await (await authedFetch('POST', '/api/garages/g2/credit-rate', { egpPerCredit: 2 })).json();
    expect(fsNotPrepaid).toEqual({ success: false, error: 'GARAGE_NOT_PREPAID' });
    const fsMissing = await (await authedFetch('POST', '/api/garages/ghost/credit-rate', { egpPerCredit: 2 })).json();
    expect(fsMissing).toEqual({ success: false, error: 'GARAGE_NOT_FOUND' });

    const db = createTestD1();
    await insertGarage(db, { id: 'g1', name: 'Garage One', billingModel: 'prepaid_credits' });
    await insertGarage(db, { id: 'g2', name: 'Garage Two', billingModel: 'per_car' });
    d1State.db = db;
    const d1Set = await (await authedFetch('POST', '/api/garages/g1/credit-rate', { egpPerCredit: 3.5 })).json();
    expect(d1Set).toEqual(fsSet);
    const d1Row = await getGarageDoc(db, 'g1');
    expect(d1Row?.creditRateOverride).toBe(fsSet.creditRate);
    const d1Clear = await (await authedFetch('POST', '/api/garages/g1/credit-rate', { clear: true })).json();
    expect(d1Clear).toEqual(fsClear);
    const d1ClearedRow = await getGarageDoc(db, 'g1');
    expect(d1ClearedRow?.creditRateOverride ?? null).toBeNull();
    const d1NotPrepaid = await (await authedFetch('POST', '/api/garages/g2/credit-rate', { egpPerCredit: 2 })).json();
    expect(d1NotPrepaid).toEqual(fsNotPrepaid);
    const d1Missing = await (await authedFetch('POST', '/api/garages/ghost/credit-rate', { egpPerCredit: 2 })).json();
    expect(d1Missing).toEqual(fsMissing);
  });
});
