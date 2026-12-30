/**
 * Phase 3 completion — people update-pin (D1-only after Firebase erasure).
 *
 * Firebase erasure PR 2 batch 7 (2026-12-08): the fs leg was deleted;
 * the D1 leg is the only leg.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { installD1BackendEnv, type D1BackendTestState, installWorkerTestSessionHeaders } from '../workerTestD1';
import { createTestD1 } from '../db/testD1';
import { insertGarage } from '../db/repos/garages';
import { saveEntityPinD1 } from '../db/writePort/pinRepo';
import { computeLookupHash } from '../pinCrypto';

import { api } from '../api';
const d1State: D1BackendTestState = { db: null };
installWorkerTestSessionHeaders(api as any, d1State);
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
    // PR M10: unified PIN-conflict contract — 409 + machine code, takenBy
    // name empty for non-admin callers.
    expect(res).toEqual({ success: false, error: 'PIN_ALREADY_TAKEN', takenBy: { name: '', role: 'صاحب جراج' } });
  });

  it('rejects a retired PIN with 409 (PR M10 contract)', async () => {
    // PR M10 regression: a PIN in retired_pins must return 409 with the
    // machine code, never a raw 500. Seed a retired PIN by rotating g1's
    // PIN (which retires the old one), then try to set g2's PIN to the
    // retired value. The pre-check sees retired PINs as taken and returns
    // PIN_ALREADY_TAKEN; the transaction defense-in-depth would return
    // PIN_PREVIOUSLY_USED. Both are 409 + machine code.
    const db = createTestD1();
    await seedD1(db, { g1: '11122', g2: '33344' });
    d1State.db = db;
    // Rotate g1's PIN — this retires '11122'.
    const rotate = await (await garageFetch('g1', { entityType: 'garages', entityId: 'g1', newPin: '55667' })).json();
    expect(rotate).toEqual({ success: true });
    // Now try to set g2's PIN to the retired '11122'. The pre-check catches
    // retired PINs as taken; either PIN_ALREADY_TAKEN (pre-check) or
    // PIN_PREVIOUSLY_USED (transaction) is acceptable — both are 409.
    const res = await (await garageFetch('g2', { entityType: 'garages', entityId: 'g2', newPin: '11122' })).json();
    expect(res.success).toBe(false);
    expect(['PIN_ALREADY_TAKEN', 'PIN_PREVIOUSLY_USED']).toContain(res.error);
  });

  it('rejects a missing entity without creating PIN rows', async () => {
    const db = createTestD1();
    d1State.db = db;
    const response = await api.fetch(new Request('http://localhost/api/people/update-pin', {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-admin-token', 'content-type': 'application/json' },
      body: JSON.stringify({ entityType: 'garages', entityId: 'missing-garage', newPin: '55667' }),
    }), workerEnv);

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ success: false, error: 'GARAGE_NOT_FOUND' });
    expect(Number((await db.prepare('SELECT COUNT(*) AS n FROM private_pins').first())?.n ?? 0)).toBe(0);
    expect(Number((await db.prepare('SELECT COUNT(*) AS n FROM pin_reservations').first())?.n ?? 0)).toBe(0);
  });

  it('does not leave PIN rows when the entity is deleted before the batch', async () => {
    const db = createTestD1();
    await seedD1(db, {});
    d1State.db = db;
    const originalBatch = db.batch.bind(db);
    db.batch = async (statements) => {
      await db.prepare('DELETE FROM garages WHERE id = ?').bind('g1').run();
      return originalBatch(statements);
    };

    const response = await api.fetch(new Request('http://localhost/api/people/update-pin', {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-admin-token', 'content-type': 'application/json' },
      body: JSON.stringify({ entityType: 'garages', entityId: 'g1', newPin: '55667' }),
    }), workerEnv);

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ success: false, error: 'GARAGE_NOT_FOUND' });
    expect(Number((await db.prepare('SELECT COUNT(*) AS n FROM private_pins').first())?.n ?? 0)).toBe(0);
    expect(Number((await db.prepare('SELECT COUNT(*) AS n FROM pin_reservations').first())?.n ?? 0)).toBe(0);
  });
});
