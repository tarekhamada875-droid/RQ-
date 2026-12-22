/**
 * Phase 3 completion — garage update (D1-only after Firebase erasure).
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

const UPDATE_BODY = { id: 'g-upd', name: 'جراج معدّل', shimmerColor: '#123456' };

async function seedD1Garage(db: NonNullable<D1BackendTestState['db']>, overrides: Record<string, unknown> = {}) {
  await db.prepare(
    'INSERT INTO garages (id, name, nameKey, phone, hourlyRate, overnightRate, status, isTrial, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(
    'g-upd',
    'جراج قديم',
    normalizeArabicNameKey('جراج قديم'),
    '01000000002',
    10,
    20,
    'pending',
    0,
    new Date('2026-11-01T08:00:00.000Z').getTime(),
    new Date('2026-11-01T08:00:00.000Z').getTime()
  ).run();
  for (const [column, value] of Object.entries(overrides)) {
    await db.prepare(`UPDATE garages SET ${column} = ? WHERE id = 'g-upd'`).bind(value).run();
  }
}

describe('Phase 3 completion — garage update (D1-only)', () => {
  beforeEach(() => {
    d1State.db = null;
    authState.db = createTestD1();
  });

  it('applies a simple field edit', async () => {
    const db = createTestD1();
    await seedD1Garage(db);
    d1State.db = db;
    const res = await (await adminPost('/api/garages/update', UPDATE_BODY)).json();
    expect(res).toEqual({ success: true });
    const garage = await db.prepare('SELECT * FROM garages WHERE id = ?').bind('g-upd').first() as any;
    expect(garage).toMatchObject({
      name: 'جراج معدّل',
      nameKey: normalizeArabicNameKey('جراج معدّل'),
      shimmerColor: '#123456'
    });
  });

  it('enforces the 30-day rate-change cooldown', async () => {
    const db = createTestD1();
    await seedD1Garage(db);
    d1State.db = db;
    const first = await (await adminPost('/api/garages/update', { id: 'g-upd', hourlyRate: 15 })).json();
    expect(first.success).toBe(true);
    const second = await (await adminPost('/api/garages/update', { id: 'g-upd', overnightRate: 25 })).json();
    expect(second.success).toBe(false);
    expect(second.error).toBe('RATE_CHANGE_COOLDOWN_ACTIVE');
    expect(second.daysRemaining).toBe(30);
    expect(typeof second.nextAllowedDate).toBe('string');
    const garage = await db.prepare('SELECT lastRateChangeDate FROM garages WHERE id = ?').bind('g-upd').first() as any;
    expect(garage.lastRateChangeDate).toBeTruthy();
  });

  it('rejects two zero rates without changing the saved rates', async () => {
    const db = createTestD1();
    await seedD1Garage(db);
    d1State.db = db;
    const res = await (await adminPost('/api/garages/update', { id: 'g-upd', hourlyRate: 0, overnightRate: 0 })).json();
    expect(res).toEqual({ success: false, error: 'GARAGE_RATE_REQUIRED' });
    const garage = await db.prepare('SELECT hourlyRate, overnightRate FROM garages WHERE id = ?').bind('g-upd').first() as any;
    expect(garage).toMatchObject({ hourlyRate: 10, overnightRate: 20 });
  });

  it('allows one paid rate when the other rate is zero', async () => {
    const db = createTestD1();
    await seedD1Garage(db);
    d1State.db = db;
    const res = await (await adminPost('/api/garages/update', { id: 'g-upd', hourlyRate: 0 })).json();
    expect(res).toEqual({ success: true });
    const garage = await db.prepare('SELECT hourlyRate, overnightRate FROM garages WHERE id = ?').bind('g-upd').first() as any;
    expect(garage).toMatchObject({ hourlyRate: 0, overnightRate: 20 });
  });

  it('stamps the trial package on first approval', async () => {
    const db = createTestD1();
    await seedD1Garage(db);
    d1State.db = db;
    const res = await (await adminPost('/api/garages/update', { id: 'g-upd', status: 'approved' })).json();
    expect(res).toEqual({ success: true });
    const garage = await db.prepare('SELECT status, isTrial, packageId, packageEndsAt FROM garages WHERE id = ?').bind('g-upd').first() as any;
    expect(garage).toMatchObject({ status: 'approved', isTrial: 1, packageId: 'trial_2d' });
    expect(Number(garage.packageEndsAt)).toBeGreaterThan(Date.now());
    const summary = await db.prepare('SELECT summaryScope, stale FROM admin_summary WHERE id = ?').bind('global').first() as any;
    expect(summary).toMatchObject({ summaryScope: 'admin', stale: 1 });
  });

  it.each(['pending', 'approved'])('preserves an existing paid package when garage status is %s', async (status) => {
    const db = createTestD1();
    const paidEndsAt = Date.now() + 30 * 24 * 60 * 60 * 1000;
    await seedD1Garage(db, {
      status,
      isTrial: 0,
      packageId: 'pkg_paid',
      packageName: 'Paid monthly',
      packageEndsAt: paidEndsAt
    });
    d1State.db = db;

    const res = await (await adminPost('/api/garages/update', { id: 'g-upd', status: 'approved' })).json();
    expect(res).toEqual({ success: true });
    const garage = await db.prepare('SELECT status, isTrial, packageId, packageName, packageEndsAt FROM garages WHERE id = ?').bind('g-upd').first() as any;
    expect(garage).toMatchObject({
      status: 'approved',
      isTrial: 0,
      packageId: 'pkg_paid',
      packageName: 'Paid monthly',
      packageEndsAt: paidEndsAt
    });
  });

  it('rejects identity conflicts on edit', async () => {
    const db = createTestD1();
    await seedD1Garage(db);
    await db.prepare(
      "INSERT INTO garages (id, name, nameKey, phone, status, createdAt, updatedAt) VALUES ('g-other', 'جراج آخر', ?, '01222222222', 'approved', 0, 0)"
    ).bind(normalizeArabicNameKey('جراج آخر')).run();
    d1State.db = db;
    const res = await (await adminPost('/api/garages/update', { id: 'g-upd', phone: '01222222222' })).json();
    expect(res).toEqual({ success: false, error: 'GARAGE_PHONE_TAKEN' });
  });

  it('fences updates during deletion and on missing garages', async () => {
    const db = createTestD1();
    await seedD1Garage(db, { isDeleting: 1 });
    d1State.db = db;
    const fence = await (await adminPost('/api/garages/update', UPDATE_BODY)).json();
    expect(fence).toEqual({ success: false, error: 'GARAGE_DELETION_IN_PROGRESS' });

    const missing = await (await adminPost('/api/garages/update', { id: 'g-none', name: 'x' })).json();
    expect(missing.success).toBe(false);
    expect(missing.error).toContain('Document not found');
  });
});
