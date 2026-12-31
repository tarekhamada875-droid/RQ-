import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createTestD1 } from '../../server/db/testD1';
import { insertGarage, updateGarageFields } from '../../server/db/repos/garages';
import { api, d1State, envWithD1, testGarageId } from './cloudflareWorkerGarageRoutes.testUtils';

describe('CF8 — Garage list and detail routes', () => {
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

  it('5. GET /api/garages and GET /api/garages/:id return live garage data', async () => {
    const listRes = await api.fetch(new Request('http://localhost/api/garages', {
      headers: { 'Authorization': 'Bearer valid-admin-token' }
    }), envWithD1());

    expect(listRes.status).toBe(200);
    const listBody = await listRes.json() as any;
    expect(listBody.success).toBe(true);
    expect(Array.isArray(listBody.garages)).toBe(true);

    const getRes = await api.fetch(new Request(`http://localhost/api/garages/${testGarageId}`, {
      headers: { 'Authorization': 'Bearer valid-admin-token' }
    }), envWithD1());

    expect(getRes.status).toBe(200);
    const getBody = await getRes.json() as any;
    expect(getBody.success).toBe(true);
    expect(getBody.garage.id).toBe(testGarageId);
  });

  it('ISSUE 3 (2026-11-19): GET /api/garages overrides stale doc-stored carsInside with the maintained-summary value', async () => {
    // Batch 4: the list route is D1-only — arm a fresh D1 and seed the
    // stale doc value (0) plus the authoritative maintained summary (67).
    d1State.db = createTestD1();
    await insertGarage(d1State.db!, {
      id: 'cars-inside-fix', name: 'Garage With Stale carsInside', hourlyRate: 25, overnightRate: 50,
      status: 'approved', createdAt: new Date('2026-10-18T13:42:05.750Z').getTime(), updatedAt: Date.now()
    });
    await updateGarageFields(d1State.db!, 'cars-inside-fix', { carsInside: 0 });
    await d1State.db!.prepare(
      'INSERT INTO maintained_summary (garageId, docId, schemaVersion, carsInside, updatedAt) VALUES (?, ?, ?, ?, ?)'
    ).bind('cars-inside-fix', 'current', 1, 67, Date.now()).run();

    const listRes = await api.fetch(new Request('http://localhost/api/garages?limit=50', {
      headers: { Authorization: 'Bearer valid-admin-token' }
    }), envWithD1());

    expect(listRes.status).toBe(200);
    const listBody = await listRes.json() as any;
    expect(listBody.success).toBe(true);
    const garage = listBody.garages.find((g: any) => g.id === 'cars-inside-fix');
    expect(garage).toBeDefined();
    // The list endpoint must have overridden the stale 0 with the maintained 67
    expect(garage.carsInside).toBe(67);
  });

  it('PR D (wiring audit): GET /api/garages floors a negative maintained carsInside at zero', async () => {
    // Batch 4: D1-only list — a drifted negative maintained count is floored at zero.
    d1State.db = createTestD1();
    await insertGarage(d1State.db!, {
      id: 'negative-cars-fix', name: 'Garage With Negative carsInside', hourlyRate: 25, overnightRate: 50,
      status: 'approved', createdAt: new Date('2026-11-30T08:00:00.000Z').getTime(), updatedAt: Date.now()
    });
    await updateGarageFields(d1State.db!, 'negative-cars-fix', { carsInside: 2 });
    await d1State.db!.prepare(
      'INSERT INTO maintained_summary (garageId, docId, schemaVersion, carsInside, updatedAt) VALUES (?, ?, ?, ?, ?)'
    ).bind('negative-cars-fix', 'current', 1, -1, Date.now()).run();

    const listRes = await api.fetch(new Request('http://localhost/api/garages?limit=50', {
      headers: { Authorization: 'Bearer valid-admin-token' }
    }), envWithD1());

    expect(listRes.status).toBe(200);
    const listBody = await listRes.json() as any;
    expect(listBody.success).toBe(true);
    const garage = listBody.garages.find((g: any) => g.id === 'negative-cars-fix');
    expect(garage).toBeDefined();
    expect(garage.carsInside).toBe(0);
  });

  it('ISSUE 3 (2026-11-19): GET /api/garages falls back to doc-stored carsInside when no maintained summary exists', async () => {
    // Batch 4: D1-only list — no maintained summary row → fall back to the
    // garage row's own carsInside.
    d1State.db = createTestD1();
    await insertGarage(d1State.db!, {
      id: 'brand-new-garage', name: 'Brand New Garage', hourlyRate: 10, overnightRate: 100,
      status: 'approved', createdAt: new Date('2026-11-19T10:00:00.000Z').getTime(), updatedAt: Date.now()
    });
    await updateGarageFields(d1State.db!, 'brand-new-garage', { carsInside: 0 });

    const listRes = await api.fetch(new Request('http://localhost/api/garages?limit=50', {
      headers: { Authorization: 'Bearer valid-admin-token' }
    }), envWithD1());

    expect(listRes.status).toBe(200);
    const listBody = await listRes.json() as any;
    const garage = listBody.garages.find((g: any) => g.id === 'brand-new-garage');
    expect(garage).toBeDefined();
    // No maintained summary → fall back to doc-stored value
    expect(garage.carsInside).toBe(0);
  });

  it('ISSUE 3 (2026-11-19): GET /api/garages ignores stale maintained summary (wrong schemaVersion) and falls back', async () => {
    // Batch 4: D1-only list — a wrong-schemaVersion summary row must be
    // ignored in favor of the garage row's own carsInside.
    d1State.db = createTestD1();
    await insertGarage(d1State.db!, {
      id: 'stale-summary-garage', name: 'Garage With Stale Summary',
      status: 'approved', createdAt: new Date('2026-10-01T00:00:00.000Z').getTime(), updatedAt: Date.now()
    });
    await updateGarageFields(d1State.db!, 'stale-summary-garage', { carsInside: 42 });
    await d1State.db!.prepare(
      'INSERT INTO maintained_summary (garageId, docId, schemaVersion, carsInside, updatedAt) VALUES (?, ?, ?, ?, ?)'
    ).bind('stale-summary-garage', 'current', 0, 999, Date.now()).run();

    const listRes = await api.fetch(new Request('http://localhost/api/garages?limit=50', {
      headers: { Authorization: 'Bearer valid-admin-token' }
    }), envWithD1());

    expect(listRes.status).toBe(200);
    const listBody = await listRes.json() as any;
    const garage = listBody.garages.find((g: any) => g.id === 'stale-summary-garage');
    expect(garage).toBeDefined();
    // Stale/wrong-schema summary → fall back to doc-stored value
    expect(garage.carsInside).toBe(42);
  });

  it('pages the garage list with a stable tie-break', async () => {
    d1State.db = createTestD1();
    for (let index = 0; index < 6; index += 1) {
      await insertGarage(d1State.db!, {
        id: `page-${index}`, name: `Garage ${index}`, status: 'approved',
        createdAt: new Date('2026-10-17T10:00:00.000Z').getTime(), updatedAt: Date.now()
      });
    }
    const fetchPage = (cursor?: string) => {
      const params = new URLSearchParams({ limit: '2' });
      if (cursor) params.set('cursor', cursor);
      return api.fetch(new Request(`http://localhost/api/garages?${params}`, {
        headers: { Authorization: 'Bearer valid-admin-token' }
      }), envWithD1());
    };
    const firstResponse = await fetchPage();
    const first = await firstResponse.json() as any;
    expect(firstResponse.status).toBe(200);
    expect(first.garages).toHaveLength(2);
    // Perf audit F1: the duplicated `items` alias is no longer sent (50% payload cut).
    expect(first.items).toBeUndefined();
    expect(first.hasMore).toBe(true);

    const secondResponse = await fetchPage(first.nextCursor);
    const second = await secondResponse.json() as any;
    const thirdResponse = await fetchPage(second.nextCursor);
    const third = await thirdResponse.json() as any;
    const ids = [...first.garages, ...second.garages, ...third.garages].map((garage: any) => garage.id);
    expect(new Set(ids).size).toBe(6);
    expect(ids).toEqual([...ids].sort((left, right) => right.localeCompare(left)));
    expect(third.hasMore).toBe(false);
    expect(third.nextCursor).toBeNull();
  });

  it('includes legacy garage records that do not have createdAt', async () => {
    d1State.db = createTestD1();
    await insertGarage(d1State.db!, {
      id: testGarageId, name: 'Existing Hardening Garage', status: 'approved',
      createdAt: new Date('2026-10-17T10:00:00.000Z').getTime(), updatedAt: Date.now()
    });
    await insertGarage(d1State.db!, {
      id: 'legacy-without-created-at-a', name: 'Legacy Garage A', status: 'approved',
      createdAt: 0, updatedAt: 0
    });
    await insertGarage(d1State.db!, {
      id: 'legacy-without-created-at-b', name: 'Legacy Garage B', status: 'approved',
      createdAt: 0, updatedAt: 0
    });

    const response = await api.fetch(new Request('http://localhost/api/garages?limit=10', {
      headers: { Authorization: 'Bearer valid-admin-token' }
    }), envWithD1());
    const body = await response.json() as any;

    expect(response.status).toBe(200);
    expect(body.garages.map((garage: any) => garage.id)).toContain(testGarageId);
    expect(body.garages.map((garage: any) => garage.id)).toContain('legacy-without-created-at-a');
    expect(body.garages.map((garage: any) => garage.id)).toContain('legacy-without-created-at-b');
    expect(body.hasMore).toBe(false);
    expect(body.nextCursor).toBeNull();
  });
});
