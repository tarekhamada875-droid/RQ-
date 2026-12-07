/**
 * Phase 3 completion — dual-backend parity for POST /api/people/update-pin
 * (creditGrantRoutes/peoplePin.ts): garage owners rotating their own PIN.
 *
 * PIN hashes are random-salted, so the tests compare the deterministic
 * lookupHash/retirement/reservation state, not the hash bytes.
 */
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MockFirestore, mockAdminAuth, installDefaultWorkerTestSessionHeaders } from '../workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../workerTestD1';
import { createTestD1 } from '../db/testD1';
import { insertGarage } from '../db/repos/garages';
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

const garageFetch = (gId: string, body: unknown) => api.fetch(new Request('http://localhost/api/people/update-pin', {
  method: 'POST',
  headers: { Authorization: `Bearer valid-garage-token-${gId}`, 'content-type': 'application/json' },
  body: JSON.stringify(body)
}), workerEnv);

const T0 = new Date('2026-12-01T10:00:00.000Z').getTime();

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

const GARAGES = [
  { id: 'g1', name: 'جراج واحد' },
  { id: 'g2', name: 'جراج اتنين' }
];

function seedFirestoreGarages() {
  for (const g of GARAGES) {
    mockDb.seed(`garages/${g.id}`, {
      ...GARAGE_COLUMN_DEFAULTS,
      name: g.name,
      status: 'active',
      createdAt: new Date(T0),
      updatedAt: new Date(T0)
    });
  }
}

function seedFirestorePin(gId: string, pin: string) {
  const lookupHash = computeLookupHash(pin);
  mockDb.seed(`private_pins/${gId}`, {
    pin: hashPinWithUniqueSalt(pin),
    pinLookupHash: lookupHash,
    entityType: 'garages',
    entityId: gId,
    updatedAt: new Date(T0)
  });
  mockDb.seed(`pin_reservations/${lookupHash}`, {
    lookupHash,
    entityType: 'garages',
    entityId: gId,
    updatedAt: new Date(T0)
  });
}

async function seedD1(db: NonNullable<D1BackendTestState['db']>, pins: Record<string, string>) {
  for (const g of GARAGES) {
    await insertGarage(db, { id: g.id, name: g.name, status: 'active', createdAt: T0, updatedAt: T0 });
  }
  for (const [gId, pin] of Object.entries(pins)) {
    await saveEntityPinD1(db, 'garages', gId, pin);
    await db.prepare('UPDATE private_pins SET updatedAt = ? WHERE id = ?').bind(T0, gId).run();
    await db.prepare('UPDATE pin_reservations SET updatedAt = ? WHERE id = ?')
      .bind(T0, computeLookupHash(pin)).run();
  }
}

describe('Phase 3 completion — dual-backend people update-pin parity', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
  });

  it('rotates a garage PIN identically and retires the old one', async () => {
    seedFirestoreGarages();
    seedFirestorePin('g1', '11122');
    const fsRes = await (await garageFetch('g1', { entityType: 'garages', entityId: 'g1', newPin: '55667' })).json();
    const fsOldHash = computeLookupHash('11122');
    const fsNewHash = computeLookupHash('55667');
    expect(fsRes).toEqual({ success: true });
    expect(mockDb.getDocument(`pin_reservations/${fsNewHash}`)).toMatchObject({ entityType: 'garages', entityId: 'g1' });
    expect(mockDb.getDocument(`retired_pins/${fsOldHash}`)).toBeTruthy();
    expect(mockDb.getDocument(`pin_reservations/${fsOldHash}`)).toBeUndefined();

    const db = createTestD1();
    await seedD1(db, { g1: '11122' });
    d1State.db = db;
    const d1Res = await (await garageFetch('g1', { entityType: 'garages', entityId: 'g1', newPin: '55667' })).json();
    expect(d1Res).toEqual(fsRes);
    const d1Private = await db.prepare('SELECT pinLookupHash FROM private_pins WHERE id = ?').bind('g1').first();
    expect(String((d1Private as any)?.pinLookupHash)).toBe(fsNewHash);
    const d1Reservation = await db.prepare('SELECT entityType, entityId FROM pin_reservations WHERE id = ?').bind(fsNewHash).first();
    expect(d1Reservation).toMatchObject({ entityType: 'garages', entityId: 'g1' });
    const d1Retired = await db.prepare('SELECT id FROM retired_pins WHERE id = ?').bind(fsOldHash).first();
    expect(d1Retired).toBeTruthy();
    const d1OldReservation = await db.prepare('SELECT id FROM pin_reservations WHERE id = ?').bind(fsOldHash).first();
    expect(d1OldReservation).toBeNull();
  });

  it('rejects a taken PIN identically without leaking the owner name to non-admins', async () => {
    seedFirestoreGarages();
    seedFirestorePin('g1', '11122');
    seedFirestorePin('g2', '99999');
    const fsRes = await (await garageFetch('g1', { entityType: 'garages', entityId: 'g1', newPin: '99999' })).json();

    const db = createTestD1();
    await seedD1(db, { g1: '11122', g2: '99999' });
    d1State.db = db;
    const d1Res = await (await garageFetch('g1', { entityType: 'garages', entityId: 'g1', newPin: '99999' })).json();

    expect(fsRes).toEqual({ success: false, error: 'PIN_ALREADY_TAKEN', takenBy: { name: '', role: 'صاحب جراج' } });
    expect(d1Res).toEqual(fsRes);
  });
});
