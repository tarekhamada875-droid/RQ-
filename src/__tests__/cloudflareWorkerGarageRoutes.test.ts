import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createTestD1 } from '../../server/db/testD1';
import { insertGarage } from '../../server/db/repos/garages';
import { api, d1State, envWithD1, testGarageId } from './cloudflareWorkerGarageRoutes.testUtils';

describe('CF8 — Garage create and update routes', () => {
  beforeEach(async () => {
    // Batch 11: the auth middleware is D1-only, so D1 is armed for every test;
    // the create/update routes then take their D1 doors.
    d1State.db = createTestD1();
    await insertGarage(d1State.db, {
      id: testGarageId, name: 'Existing Hardening Garage', hourlyRate: 10,
      overnightRate: 50, status: 'approved', dailyCapacity: 40
    });
  });

  afterEach(() => {
    d1State.db = null;
  });

  it('1. POST /api/garages/create creates new garage record and pin', async () => {
    // Unauthenticated
    const unauthRes = await api.fetch(new Request('http://localhost/api/garages/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'New Test Garage', pin: '9876' })
    }));
    expect(unauthRes.status).toBe(401);

    const testPin = String(Math.floor(10000 + Math.random() * 90000));
    const createRes = await api.fetch(new Request('http://localhost/api/garages/create', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer valid-admin-token'
      },
      body: JSON.stringify({
        name: 'New Test Garage',
        phone: '01099990000',
        pin: testPin,
        hourlyRate: 10,
        overnightRate: 20,
        isTrial: true
      })
    }), envWithD1());

    expect(createRes.status).toBe(200);
    const body = await createRes.json() as any;
    expect(body.success).toBe(true);
    expect(body.id).toBeDefined();
  });

  it('1b. POST /api/garages/create stores the canonical phone form (audit N9 parity)', async () => {
    const testPin = String(Math.floor(10000 + Math.random() * 90000));
    const createRes = await api.fetch(new Request('http://localhost/api/garages/create', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer valid-admin-token'
      },
      body: JSON.stringify({
        name: 'Phone Normalization Garage',
        phone: ' 010-1234 5678 ',
        pin: testPin,
        hourlyRate: 10,
        overnightRate: 20,
        isTrial: true
      })
    }), { ...envWithD1() });

    expect(createRes.status).toBe(200);
    const body = await createRes.json() as any;
    const stored = await d1State.db!.prepare('SELECT phone FROM garages WHERE id = ?').bind(body.id).first() as any;
    expect(stored).toMatchObject({ phone: '01012345678' });
  });

  it('prevents delegates from requesting a trial garage during creation', async () => {
    const garagesBefore = await d1State.db!.prepare('SELECT * FROM garages').all();
    const response = await api.fetch(new Request('http://localhost/api/garages/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-delegate-token' },
      body: JSON.stringify({ name: 'Delegate Trial Garage', pin: '81726354', isTrial: true })
    }), envWithD1());

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ success: false, code: 'FORBIDDEN', error: 'FORBIDDEN: Trial activation requires Admin approval', statusCode: 403 });
    const garagesAfter = await d1State.db!.prepare('SELECT * FROM garages').all();
    expect(garagesAfter.results).toEqual(garagesBefore.results);
  });

  it('rejects legacy garage creation fields before any write', async () => {
    const garagesBefore = await d1State.db!.prepare('SELECT * FROM garages').all();
    const pinsBefore = await d1State.db!.prepare('SELECT * FROM private_pins').all();
    const response = await api.fetch(new Request('http://localhost/api/garages/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({ name: 'Legacy Field Garage', pin: '12345', billingModel: 'subscription' })
    }), envWithD1());

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ success: false, error: 'RETIRED_GARAGE_FIELD', field: 'billingModel' });
    const garagesAfter = await d1State.db!.prepare('SELECT * FROM garages').all();
    expect(garagesAfter.results).toEqual(garagesBefore.results);
    const pinsAfter = await d1State.db!.prepare('SELECT * FROM private_pins').all();
    expect(pinsAfter.results).toEqual(pinsBefore.results);
  });

  it('2. POST /api/garages/update updates garage configuration fields', async () => {
    const updateRes = await api.fetch(new Request('http://localhost/api/garages/update', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer valid-admin-token'
      },
      body: JSON.stringify({
        id: testGarageId,
        hourlyRate: 15,
        overnightRate: 60,
        ownerName: 'Hardened Owner'
      })
    }), envWithD1());

    expect(updateRes.status).toBe(200);
    const body = await updateRes.json() as any;
    expect(body.success).toBe(true);
  });

  it('2b. POST /api/garages/update stores the canonical phone form (audit N9 parity)', async () => {
    const updateRes = await api.fetch(new Request('http://localhost/api/garages/update', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer valid-admin-token'
      },
      body: JSON.stringify({
        id: testGarageId,
        phone: ' +20(100)123-4567 '
      })
    }), { ...envWithD1() });

    expect(updateRes.status).toBe(200);
    expect(await d1State.db!.prepare('SELECT phone FROM garages WHERE id = ?').bind(testGarageId).first())
      .toMatchObject({ phone: '+201001234567' });

    const arabicRes = await api.fetch(new Request('http://localhost/api/garages/update', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer valid-admin-token'
      },
      body: JSON.stringify({
        id: testGarageId,
        phone: '٠١٠١٢٣٤٥٦٧٨'
      })
    }), { ...envWithD1() });

    expect(arabicRes.status).toBe(200);
    expect(await d1State.db!.prepare('SELECT phone FROM garages WHERE id = ?').bind(testGarageId).first())
      .toMatchObject({ phone: '01012345678' });
  });
});
