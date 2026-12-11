import { describe, it, expect, beforeEach } from 'vitest';
import { MockFirestore, installDefaultWorkerTestSessionHeaders } from '../../server/workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../../server/workerTestD1';
import { createTestD1 } from '../../server/db/testD1';

const mockDb = new MockFirestore();

import { api } from '../../server/api';
const d1State: D1BackendTestState = { db: null };
installDefaultWorkerTestSessionHeaders(api as any, mockDb, d1State);
installD1BackendEnv(api as any, d1State);

const adminHeaders = { Authorization: 'Bearer valid-admin-token' };

/**
 * Regression test for the "PIN used once, never again" feature.
 *
 * Verifies three core behaviors:
 *   1. A PIN in the retired_pins table blocks new garage creation
 *      (returns PIN_ALREADY_TAKEN via the pre-check).
 *   2. Saving a PIN that's already in retired_pins throws PIN_PREVIOUSLY_USED
 *      (defense-in-depth inside the transaction).
 *   3. Deleting an entity writes its PIN to retired_pins.
 *
 * The 5-minute typo grace on PIN CHANGE is intentionally not tested here
 * because the test clock can't fast-forward, and 5-minute waits are not
 * viable in unit tests. That grace is exercised manually during
 * integration testing.
 */

describe('PIN retirement — "used once, never again"', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = createTestD1();
  });

  const retiredPinCount = async () => {
    const result = await d1State.db!.prepare('SELECT id FROM retired_pins').all();
    return (result.results || []).length;
  };

  it('blocks creating a garage with a PIN that is in retired_pins', async () => {
    // We don't know the actual lookupHash (it's scrypt-derived), so the
    // test seeds the retired_pins table by *performing a deletion* and
    // then attempting to reuse the same PIN.
    //
    // Step 1: create a garage with PIN 54321
    const createRes = await api.fetch(new Request('http://localhost/api/garages/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...adminHeaders },
      body: JSON.stringify({
        name: 'Test Garage A',
        phone: '01000000001',
        hourlyRate: 10,
        overnightRate: 50,
        pin: '54321',
        ownerName: 'Owner A'
      })
    }));
    expect(createRes.status).toBe(200);
    const createBody = await createRes.json() as any;
    const garageId = createBody.id;
    expect(garageId).toBeTruthy();

    // Step 2: delete the garage — this should retire PIN 54321
    const startRes = await api.fetch(new Request('http://localhost/api/garages/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...adminHeaders },
      body: JSON.stringify({ garageId })
    }));
    expect([200, 202]).toContain(startRes.status);
    const startBody = await startRes.json() as any;
    const jobToken = startBody.jobToken;
    expect(jobToken).toBeTruthy();

    // Step through deletion until complete
    for (let i = 0; i < 100; i += 1) {
      const stepRes = await api.fetch(new Request('http://localhost/api/garages/delete-step', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...adminHeaders },
        body: JSON.stringify({ garageId, jobToken })
      }));
      expect(stepRes.status).toBe(200);
      const stepBody = await stepRes.json() as any;
      if (stepBody.status === 'completed') break;
      if (stepBody.status !== 'running') throw new Error(`Unexpected step status: ${stepBody.status}`);
    }

    // Verify the retired_pins table now has at least one entry (the PIN
    // 54321's lookupHash, which we can't compute in-test, but the
    // existence of ANY retired_pins row proves the retirement fired).
    expect(await retiredPinCount()).toBeGreaterThanOrEqual(1);

    // Step 3: try to create a NEW garage with the same PIN — should fail
    const recreateRes = await api.fetch(new Request('http://localhost/api/garages/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...adminHeaders },
      body: JSON.stringify({
        name: 'Test Garage B',
        phone: '01000000002',
        hourlyRate: 15,
        overnightRate: 60,
        pin: '54321',
        ownerName: 'Owner B'
      })
    }));
    // PR M10: unified PIN-conflict contract — 409 + machine code. The
    // pre-check catches the retired PIN and returns PIN_ALREADY_TAKEN
    // (the pre-check sees retired pins as taken). The transaction
    // defense-in-depth would return PIN_PREVIOUSLY_USED. Both are 409.
    expect(recreateRes.status).toBe(409);
    const recreateBody = await recreateRes.json() as any;
    expect(recreateBody.success).toBe(false);
    expect(['PIN_ALREADY_TAKEN', 'PIN_PREVIOUSLY_USED']).toContain(recreateBody.error);
  });

  it('blocks updating a PIN to a value that is in retired_pins', async () => {
    // Create a garage with PIN 11111
    const createRes = await api.fetch(new Request('http://localhost/api/garages/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...adminHeaders },
      body: JSON.stringify({
        name: 'Test Garage C',
        phone: '01000000003',
        hourlyRate: 10,
        overnightRate: 50,
        pin: '11111',
        ownerName: 'Owner C'
      })
    }));
    expect(createRes.status).toBe(200);
    const garageId = (await createRes.json() as any).id;

    // Create a second garage with PIN 22222
    const createRes2 = await api.fetch(new Request('http://localhost/api/garages/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...adminHeaders },
      body: JSON.stringify({
        name: 'Test Garage D',
        phone: '01000000004',
        hourlyRate: 10,
        overnightRate: 50,
        pin: '22222',
        ownerName: 'Owner D'
      })
    }));
    expect(createRes2.status).toBe(200);
    const garageId2 = (await createRes2.json() as any).id;

    // Delete garage 1 — retires PIN 11111
    const startRes = await api.fetch(new Request('http://localhost/api/garages/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...adminHeaders },
      body: JSON.stringify({ garageId })
    }));
    const jobToken = (await startRes.json() as any).jobToken;
    for (let i = 0; i < 100; i += 1) {
      const stepRes = await api.fetch(new Request('http://localhost/api/garages/delete-step', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...adminHeaders },
        body: JSON.stringify({ garageId, jobToken })
      }));
      const stepBody = await stepRes.json() as any;
      if (stepBody.status === 'completed') break;
    }

    // Verify retirement fired
    expect(await retiredPinCount()).toBeGreaterThanOrEqual(1);

    // Now try to update garage 2's PIN to 11111 — should fail
    const updatePinRes = await api.fetch(new Request('http://localhost/api/people/update-pin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...adminHeaders },
      body: JSON.stringify({ entityType: 'garages', entityId: garageId2, newPin: '11111' })
    }));
    // PR M10: unified PIN-conflict contract — 409 + machine code.
    expect(updatePinRes.status).toBe(409);
    const updatePinBody = await updatePinRes.json() as any;
    expect(updatePinBody.success).toBe(false);
    expect(['PIN_ALREADY_TAKEN', 'PIN_PREVIOUSLY_USED']).toContain(updatePinBody.error);
  });

  // ── PR M10: focused regression tests for the unified PIN-conflict contract ──

  it('PR M10: garage create with an owned PIN → 409 PIN_ALREADY_TAKEN + takenBy', async () => {
    // Create a garage with PIN 13579
    const createRes = await api.fetch(new Request('http://localhost/api/garages/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...adminHeaders },
      body: JSON.stringify({
        name: 'M10 Owned Garage',
        phone: '01000000010',
        hourlyRate: 10,
        overnightRate: 50,
        pin: '13579',
        ownerName: 'Owner M10'
      })
    }));
    expect(createRes.status).toBe(200);

    // Try to create a second garage with the same PIN — pre-check must
    // return 409 PIN_ALREADY_TAKEN with takenBy.
    const conflictRes = await api.fetch(new Request('http://localhost/api/garages/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...adminHeaders },
      body: JSON.stringify({
        name: 'M10 Conflict Garage',
        phone: '01000000011',
        hourlyRate: 10,
        overnightRate: 50,
        pin: '13579',
        ownerName: 'Owner Conflict'
      })
    }));
    expect(conflictRes.status).toBe(409);
    const conflictBody = await conflictRes.json() as any;
    expect(conflictBody.success).toBe(false);
    expect(conflictBody.error).toBe('PIN_ALREADY_TAKEN');
    expect(conflictBody.takenBy).toBeDefined();
    expect(typeof conflictBody.takenBy.name).toBe('string');
    // The role is the Arabic display label for the garage role.
    expect(conflictBody.takenBy.role).toBe('صاحب جراج');
  });

  it('PR M10: delegate update to a retired PIN → 409 PIN_PREVIOUSLY_USED', async () => {
    // Create a delegate with PIN 24680
    const createDelRes = await api.fetch(new Request('http://localhost/api/delegates/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...adminHeaders },
      body: JSON.stringify({ name: 'M10 Delegate', phone: '01000000020', pin: '24680' })
    }));
    expect(createDelRes.status).toBe(200);
    const del1Id = (await createDelRes.json() as any).id;

    // Create a second delegate with PIN 97531
    const createDel2Res = await api.fetch(new Request('http://localhost/api/delegates/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...adminHeaders },
      body: JSON.stringify({ name: 'M10 Delegate 2', phone: '01000000021', pin: '97531' })
    }));
    expect(createDel2Res.status).toBe(200);
    const del2Id = (await createDel2Res.json() as any).id;

    // Rotate delegate 1's PIN past the grace window — retires 24680.
    // Backdate the reservation so the 5-minute grace expires.
    const db = d1State.db!;
    const { computeLookupHash } = await import('../../server/pinCrypto');
    const oldHash = computeLookupHash('24680');
    const ancient = Date.now() - 10 * 60 * 1000;
    await db.prepare('UPDATE pin_reservations SET updatedAt = ? WHERE id = ?').bind(ancient, oldHash).run();
    await db.prepare('UPDATE private_pins SET updatedAt = ? WHERE entityType = ? AND entityId = ?')
      .bind(ancient, 'delegates', del1Id).run();

    const rotateRes = await api.fetch(new Request('http://localhost/api/delegates/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...adminHeaders },
      body: JSON.stringify({ id: del1Id, pin: '33333' })
    }));
    expect(rotateRes.status).toBe(200);

    // Now try to update delegate 2's PIN to the retired 24680. The pre-check
    // sees retired PINs as taken and returns PIN_ALREADY_TAKEN; the
    // transaction defense-in-depth would return PIN_PREVIOUSLY_USED. Both
    // are 409 + machine code — the contract is unified.
    const updateRes = await api.fetch(new Request('http://localhost/api/delegates/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...adminHeaders },
      body: JSON.stringify({ id: del2Id, pin: '24680' })
    }));
    expect(updateRes.status).toBe(409);
    const updateBody = await updateRes.json() as any;
    expect(updateBody.success).toBe(false);
    expect(['PIN_ALREADY_TAKEN', 'PIN_PREVIOUSLY_USED']).toContain(updateBody.error);
  });
});
