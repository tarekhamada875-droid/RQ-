/**
 * Phase 3 completion — people update-pin (D1-only after Firebase erasure).
 *
 * Firebase erasure PR 2 batch 7 (2026-12-08): the fs leg was deleted;
 * the D1 leg is the only leg.
 */
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MockFirestore, mockAdminAuth, installDefaultWorkerTestSessionHeaders } from '../workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../workerTestD1';
import { createTestD1 } from '../db/testD1';
import { insertGarage } from '../db/repos/garages';
import { saveEntityPinD1 } from '../db/writePort/pinRepo';
import { computeLookupHash } from '../pinCrypto';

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

const GARAGES = [
  { id: 'g1', name: 'جراج واحد' },
  { id: 'g2', name: 'جراج اتنين' }
];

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

describe('Phase 3 completion — people update-pin (D1-only)', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
  });

  it('rotates a garage PIN and retires the old one', async () => {
    const db = createTestD1();
    await seedD1(db, { g1: '11122' });
    d1State.db = db;
    const res = await (await garageFetch('g1', { entityType: 'garages', entityId: 'g1', newPin: '55667' })).json();
    const oldHash = computeLookupHash('11122');
    const newHash = computeLookupHash('55667');
    expect(res).toEqual({ success: true });
    const privateRow = await db.prepare('SELECT pinLookupHash FROM private_pins WHERE id = ?').bind('g1').first();
    expect(String((privateRow as any)?.pinLookupHash)).toBe(newHash);
    const reservation = await db.prepare('SELECT entityType, entityId FROM pin_reservations WHERE id = ?').bind(newHash).first();
    expect(reservation).toMatchObject({ entityType: 'garages', entityId: 'g1' });
    const retired = await db.prepare('SELECT id FROM retired_pins WHERE id = ?').bind(oldHash).first();
    expect(retired).toBeTruthy();
    const oldReservation = await db.prepare('SELECT id FROM pin_reservations WHERE id = ?').bind(oldHash).first();
    expect(oldReservation).toBeNull();
  });

  it('rejects a taken PIN without leaking the owner name to non-admins', async () => {
    const db = createTestD1();
    await seedD1(db, { g1: '11122', g2: '99999' });
    d1State.db = db;
    const res = await (await garageFetch('g1', { entityType: 'garages', entityId: 'g1', newPin: '99999' })).json();
    expect(res).toEqual({ success: false, error: 'PIN_ALREADY_TAKEN', takenBy: { name: '', role: 'صاحب جراج' } });
  });
});
