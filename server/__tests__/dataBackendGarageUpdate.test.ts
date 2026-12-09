/**
 * Phase 3 completion — dual-backend parity for POST /api/garages/update
 * (garageRoutes/update.ts Handler 2): field edits, the server-side 30-day
 * rate-change cooldown, the transactional trial-credit grant on first
 * approval, identity conflicts, and the deletion fence.
 */
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MockFirestore, mockAdminAuth, installDefaultWorkerTestSessionHeaders } from '../workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../workerTestD1';
import { createTestD1 } from '../db/testD1';
import { normalizeArabicNameKey } from '../garageIdentity';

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
const authState: D1BackendTestState = { db: null };
installDefaultWorkerTestSessionHeaders(api as any, mockDb, {
  get db() { return d1State.db ?? authState.db; }
});
installD1BackendEnv(api as any, d1State);

// Auth is D1-only since batch 11, so the Firestore leg still needs a DB
// binding for the session lookup — without DATA_BACKEND, so the route body
// keeps the legacy door.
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

function seedGarage(overrides: Record<string, unknown> = {}) {
  mockDb.seed('garages/g-upd', {
    name: 'جراج قديم',
    nameKey: normalizeArabicNameKey('جراج قديم'),
    phone: '01000000002',
    hourlyRate: 10,
    overnightRate: 20,
    status: 'pending',
    isTrial: false,
    credits: 0,
    createdAt: new Date('2026-11-01T08:00:00.000Z'),
    updatedAt: new Date('2026-11-01T08:00:00.000Z'),
    ...overrides
  });
}

async function seedD1Garage(db: NonNullable<D1BackendTestState['db']>, overrides: Record<string, unknown> = {}) {
  await db.prepare(
    'INSERT INTO garages (id, name, nameKey, phone, hourlyRate, overnightRate, status, isTrial, credits, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(
    'g-upd',
    'جراج قديم',
    normalizeArabicNameKey('جراج قديم'),
    '01000000002',
    10,
    20,
    'pending',
    0,
    0,
    new Date('2026-11-01T08:00:00.000Z').getTime(),
    new Date('2026-11-01T08:00:00.000Z').getTime()
  ).run();
  for (const [column, value] of Object.entries(overrides)) {
    await db.prepare(`UPDATE garages SET ${column} = ? WHERE id = 'g-upd'`).bind(value).run();
  }
}

describe('Phase 3 completion — dual-backend garage update parity', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
    authState.db = createTestD1();
  });

  it('applies a simple field edit identically', async () => {
    seedGarage();
    const fsRes = await (await adminPost('/api/garages/update', UPDATE_BODY)).json();
    expect(fsRes.success).toBe(true);
    const fsGarage = mockDb.getDocument('garages/g-upd');
    expect(fsGarage).toMatchObject({
      name: 'جراج معدّل',
      nameKey: normalizeArabicNameKey('جراج معدّل'),
      shimmerColor: '#123456'
    });

    const db = createTestD1();
    await seedD1Garage(db);
    d1State.db = db;
    const d1Res = await (await adminPost('/api/garages/update', UPDATE_BODY)).json();
    expect(d1Res).toEqual(fsRes);
    const d1Garage = await db.prepare('SELECT * FROM garages WHERE id = ?').bind('g-upd').first() as any;
    expect(d1Garage).toMatchObject({
      name: 'جراج معدّل',
      nameKey: normalizeArabicNameKey('جراج معدّل'),
      shimmerColor: '#123456'
    });
  });

  it('enforces the 30-day rate-change cooldown identically', async () => {
    seedGarage();
    const fsFirst = await (await adminPost('/api/garages/update', { id: 'g-upd', hourlyRate: 15 })).json();
    expect(fsFirst.success).toBe(true);
    const fsSecond = await (await adminPost('/api/garages/update', { id: 'g-upd', overnightRate: 25 })).json();
    expect(fsSecond.success).toBe(false);
    expect(fsSecond.error).toBe('RATE_CHANGE_COOLDOWN_ACTIVE');
    expect(fsSecond.daysRemaining).toBe(30);
    expect(typeof fsSecond.nextAllowedDate).toBe('string');

    const db = createTestD1();
    await seedD1Garage(db);
    d1State.db = db;
    const d1First = await (await adminPost('/api/garages/update', { id: 'g-upd', hourlyRate: 15 })).json();
    expect(d1First.success).toBe(true);
    const d1Second = await (await adminPost('/api/garages/update', { id: 'g-upd', overnightRate: 25 })).json();
    expect(d1Second.success).toBe(fsSecond.success);
    expect(d1Second.error).toBe(fsSecond.error);
    expect(d1Second.daysRemaining).toBe(fsSecond.daysRemaining);
    expect(typeof d1Second.nextAllowedDate).toBe('string');
    const fsGarage = mockDb.getDocument('garages/g-upd');
    expect(fsGarage.lastRateChangeDate).toBeTruthy();
    const d1Garage = await db.prepare('SELECT lastRateChangeDate FROM garages WHERE id = ?').bind('g-upd').first() as any;
    expect(d1Garage.lastRateChangeDate).toBeTruthy();
  });

  it('grants trial credits on first approval identically', async () => {
    seedGarage();
    const fsRes = await (await adminPost('/api/garages/update', { id: 'g-upd', status: 'approved' })).json();
    expect(fsRes.success).toBe(true);
    const fsGarage = mockDb.getDocument('garages/g-upd');
    expect(fsGarage).toMatchObject({ status: 'approved', isTrial: true, credits: 50 });
    const fsSummary = mockDb.getDocument('admin_summary/global');
    expect(fsSummary).toMatchObject({ summaryScope: 'admin', stale: true });

    const db = createTestD1();
    await seedD1Garage(db);
    d1State.db = db;
    const d1Res = await (await adminPost('/api/garages/update', { id: 'g-upd', status: 'approved' })).json();
    expect(d1Res).toEqual(fsRes);
    const d1Garage = await db.prepare('SELECT status, isTrial, credits FROM garages WHERE id = ?').bind('g-upd').first() as any;
    expect(d1Garage).toMatchObject({ status: 'approved', isTrial: 1, credits: 50 });
    const d1Ledger = await db.prepare('SELECT kind, amount, balanceAfter, source FROM credit_ledger WHERE garageId = ?')
      .bind('g-upd').all();
    expect(d1Ledger.results?.length).toBe(1);
    expect(d1Ledger.results?.[0]).toMatchObject({ kind: 'trial_grant', amount: 50, balanceAfter: 50, source: 'garage_approval_trial' });
    const d1Summary = await db.prepare('SELECT summaryScope, stale FROM admin_summary WHERE id = ?').bind('global').first() as any;
    expect(d1Summary).toMatchObject({ summaryScope: 'admin', stale: 1 });
  });

  it('rejects identity conflicts on edit identically', async () => {
    seedGarage();
    mockDb.seed('garages/g-other', {
      name: 'جراج آخر',
      nameKey: normalizeArabicNameKey('جراج آخر'),
      phone: '01222222222',
      status: 'approved',
      createdAt: new Date('2026-11-01T08:00:00.000Z'),
      updatedAt: new Date('2026-11-01T08:00:00.000Z')
    });
    const fsRes = await (await adminPost('/api/garages/update', { id: 'g-upd', phone: '01222222222' })).json();
    expect(fsRes).toEqual({ success: false, error: 'GARAGE_PHONE_TAKEN' });

    const db = createTestD1();
    await seedD1Garage(db);
    await db.prepare(
      "INSERT INTO garages (id, name, nameKey, phone, status, createdAt, updatedAt) VALUES ('g-other', 'جراج آخر', ?, '01222222222', 'approved', 0, 0)"
    ).bind(normalizeArabicNameKey('جراج آخر')).run();
    d1State.db = db;
    const d1Res = await (await adminPost('/api/garages/update', { id: 'g-upd', phone: '01222222222' })).json();
    expect(d1Res).toEqual(fsRes);
  });

  it('fences updates during deletion and on missing garages identically', async () => {
    seedGarage({ isDeleting: true });
    const fsFence = await (await adminPost('/api/garages/update', UPDATE_BODY)).json();
    expect(fsFence).toEqual({ success: false, error: 'GARAGE_DELETION_IN_PROGRESS' });

    const fsMissing = await (await adminPost('/api/garages/update', { id: 'g-none', name: 'x' })).json();
    expect(fsMissing.success).toBe(false);
    expect(fsMissing.error).toContain('Document not found');

    const db = createTestD1();
    await seedD1Garage(db, { isDeleting: 1 });
    d1State.db = db;
    const d1Fence = await (await adminPost('/api/garages/update', UPDATE_BODY)).json();
    expect(d1Fence).toEqual(fsFence);

    const d1Missing = await (await adminPost('/api/garages/update', { id: 'g-none', name: 'x' })).json();
    expect(d1Missing).toEqual(fsMissing);
  });
});
