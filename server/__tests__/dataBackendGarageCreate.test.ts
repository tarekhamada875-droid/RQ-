/**
 * Phase 3 completion — garage create (D1-only after Firebase erasure).
 *
 * Firebase erasure PR 2 batch 4 (2026-12-08): the fs leg was deleted;
 * the D1 leg is the only leg. The pinned values from the deleted fs leg
 * are preserved as literal assertions.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { installD1BackendEnv, type D1BackendTestState, installWorkerTestSessionHeaders } from '../workerTestD1';
import { createTestD1 } from '../db/testD1';
import { normalizeArabicNameKey } from '../garageIdentity';

import { api } from '../api';
const d1State: D1BackendTestState = { db: null };
const authState: D1BackendTestState = { db: null };
installWorkerTestSessionHeaders(api as any, {
  get db() { return d1State.db ?? authState.db; }
});
installD1BackendEnv(api as any, d1State);

// Auth is D1-only since batch 11, so every route needs a DB binding for the
// session lookup.
const workerEnv = () => ({
  BACKEND_OPERATOR_TOKEN: 'test-operator-token-32-chars-long!!',
  DB: authState.db
});

const adminPost = (path: string, body: unknown, headers: Record<string, string> = {}) => api.fetch(new Request(`http://localhost${path}`, {
  method: 'POST',
  headers: { Authorization: 'Bearer valid-admin-token', 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body)
}), workerEnv());

const delegatePost = (path: string, body: unknown) => api.fetch(new Request(`http://localhost${path}`, {
  method: 'POST',
  headers: { Authorization: 'Bearer valid-delegate-token', 'content-type': 'application/json' },
  body: JSON.stringify(body)
}), workerEnv());

const CREATE_BODY = {
  name: 'جراج التسوية',
  phone: '01000000001',
  hourlyRate: 10,
  pin: '55667',
  idempotencyKey: '66666666-6666-4666-8666-666666666666'
};

async function seedD1Existing(db: NonNullable<D1BackendTestState['db']>, name: string, phone: string) {
  await db.prepare(
    'INSERT INTO garages (id, name, nameKey, phone, status, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).bind('g-existing', name, normalizeArabicNameKey(name), phone, 'active',
    new Date('2026-11-01T08:00:00.000Z').getTime(), new Date('2026-11-01T08:00:00.000Z').getTime()).run();
}

describe('Phase 3 completion — garage create (D1-only)', () => {
  beforeEach(() => {
    d1State.db = null;
    authState.db = createTestD1();
  });

  it('creates an approved trial garage', async () => {
    const db = createTestD1();
    d1State.db = db;
    const res = await (await adminPost('/api/garages/create', CREATE_BODY)).json();
    expect(res.success).toBe(true);
    expect(typeof res.id).toBe('string');
    const garage = await db.prepare('SELECT * FROM garages WHERE id = ?').bind(res.id).first() as any;
    expect(garage).toMatchObject({
      name: 'جراج التسوية',
      nameKey: normalizeArabicNameKey('جراج التسوية'),
      phone: '01000000001',
      hourlyRate: 10,
      status: 'approved',
      packageId: 'trial_2d',
      carsInside: 0
    });
    expect(garage.isTrial).toBe(1);
    expect(garage.packageEndsAt).toBeGreaterThan(Date.now());
    const summary = await db.prepare('SELECT carsInside, schemaVersion, name FROM maintained_summary WHERE garageId = ? AND docId = ?')
      .bind(res.id, 'current').first() as any;
    expect(summary).toMatchObject({ carsInside: 0, schemaVersion: 1, name: 'جراج التسوية' });
    const activity = await db.prepare('SELECT actionType FROM activity_logs WHERE garageId = ?').bind(res.id).all();
    expect(activity.results?.length).toBe(1);
    expect(activity.results?.[0]).toMatchObject({ actionType: 'create' });
    const privatePin = await db.prepare('SELECT entityType FROM private_pins WHERE id = ?').bind(res.id).first() as any;
    expect(privatePin?.entityType).toBe('garages');
  });

  it('rejects a duplicate garage name', async () => {
    const db = createTestD1();
    await seedD1Existing(db, 'جراج التسوية', '01999999999');
    d1State.db = db;
    const res = await (await adminPost('/api/garages/create', CREATE_BODY)).json();
    expect(res).toEqual({ success: false, error: 'GARAGE_NAME_TAKEN' });
  });

  it('rejects a duplicate phone', async () => {
    const db = createTestD1();
    await seedD1Existing(db, 'جراج آخر', '01000000001');
    d1State.db = db;
    const res = await (await adminPost('/api/garages/create', CREATE_BODY)).json();
    expect(res).toEqual({ success: false, error: 'GARAGE_PHONE_TAKEN' });
  });

  it('replays the cached result for a repeated idempotency key', async () => {
    const db = createTestD1();
    d1State.db = db;
    const first = await (await adminPost('/api/garages/create', CREATE_BODY)).json();
    const replay = await (await adminPost('/api/garages/create', CREATE_BODY)).json();
    expect(replay).toEqual(first);
    expect(replay.id).toBe(first.id);
    const count = await db.prepare('SELECT COUNT(*) AS n FROM garages').first() as any;
    expect(Number(count.n)).toBe(1);
  });

  it('replays delegate creation without regenerating its PIN', async () => {
    const db = createTestD1();
    d1State.db = db;
    const body = {
      name: 'جراج المندوب',
      phone: '01000000001',
      hourlyRate: 10,
      idempotencyKey: '12121212-1212-4212-8212-121212121212'
    };
    const first = await (await delegatePost('/api/garages/create', body)).json();
    const replay = await (await delegatePost('/api/garages/create', body)).json();
    expect(first.success).toBe(true);
    expect(replay).toEqual(first);
    const count = await db.prepare('SELECT COUNT(*) AS n FROM garages').first() as any;
    expect(Number(count.n)).toBe(1);
  });
});
