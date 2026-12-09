/**
 * Phase 3 completion — dual-backend parity for POST /api/garages/create
 * (garageRoutes/create.ts Handler 1): admin-created approved garage with
 * trial credits, identity-conflict rejection, and idempotent replay.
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

const CREATE_BODY = {
  name: 'جراج التسوية',
  phone: '01000000001',
  hourlyRate: 10,
  pin: '55667',
  idempotencyKey: '66666666-6666-4666-8666-666666666666'
};

function seedExistingGarage(name: string, phone: string) {
  mockDb.seed('garages/g-existing', {
    name,
    nameKey: normalizeArabicNameKey(name),
    phone,
    status: 'active',
    createdAt: new Date('2026-11-01T08:00:00.000Z'),
    updatedAt: new Date('2026-11-01T08:00:00.000Z')
  });
}

async function seedD1Existing(db: NonNullable<D1BackendTestState['db']>, name: string, phone: string) {
  await db.prepare(
    'INSERT INTO garages (id, name, nameKey, phone, status, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).bind('g-existing', name, normalizeArabicNameKey(name), phone, 'active',
    new Date('2026-11-01T08:00:00.000Z').getTime(), new Date('2026-11-01T08:00:00.000Z').getTime()).run();
}

describe('Phase 3 completion — dual-backend garage create parity', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
    authState.db = createTestD1();
  });

  it('creates an approved trial garage identically', async () => {
    const fsRes = await (await adminPost('/api/garages/create', CREATE_BODY)).json();
    expect(fsRes.success).toBe(true);
    expect(typeof fsRes.id).toBe('string');
    const fsGarage = mockDb.getDocument(`garages/${fsRes.id}`);
    expect(fsGarage).toMatchObject({
      name: 'جراج التسوية',
      nameKey: normalizeArabicNameKey('جراج التسوية'),
      phone: '01000000001',
      hourlyRate: 10,
      billingModel: 'prepaid_credits',
      status: 'approved',
      credits: 50,
      isTrial: true,
      carsInside: 0
    });
    expect(fsGarage.pin ?? fsGarage.ownerPin ?? fsGarage.adminPin ?? null).toBeFalsy();

    const db = createTestD1();
    d1State.db = db;
    const d1Res = await (await adminPost('/api/garages/create', CREATE_BODY)).json();
    expect(d1Res.success).toBe(true);
    expect(typeof d1Res.id).toBe('string');
    const d1Garage = await db.prepare('SELECT * FROM garages WHERE id = ?').bind(d1Res.id).first() as any;
    expect(d1Garage).toMatchObject({
      name: 'جراج التسوية',
      nameKey: normalizeArabicNameKey('جراج التسوية'),
      phone: '01000000001',
      hourlyRate: 10,
      billingModel: 'prepaid_credits',
      status: 'approved',
      credits: 50,
      carsInside: 0
    });
    expect(d1Garage.isTrial).toBe(1);
    const d1Ledger = await db.prepare('SELECT kind, amount, balanceAfter, source FROM credit_ledger WHERE garageId = ?')
      .bind(d1Res.id).all();
    expect(d1Ledger.results?.length).toBe(1);
    expect(d1Ledger.results?.[0]).toMatchObject({ kind: 'trial_grant', amount: 50, balanceAfter: 50, source: 'garage_creation_trial' });
    const d1Summary = await db.prepare('SELECT carsInside, schemaVersion, name FROM maintained_summary WHERE garageId = ? AND docId = ?')
      .bind(d1Res.id, 'current').first() as any;
    expect(d1Summary).toMatchObject({ carsInside: 0, schemaVersion: 1, name: 'جراج التسوية' });
    const d1Activity = await db.prepare('SELECT actionType FROM activity_logs WHERE garageId = ?').bind(d1Res.id).all();
    expect(d1Activity.results?.length).toBe(1);
    expect(d1Activity.results?.[0]).toMatchObject({ actionType: 'create' });
    const d1Private = await db.prepare('SELECT entityType FROM private_pins WHERE id = ?').bind(d1Res.id).first() as any;
    expect(d1Private?.entityType).toBe('garages');
  });

  it('rejects a duplicate garage name identically', async () => {
    seedExistingGarage('جراج التسوية', '01999999999');
    const fsRes = await (await adminPost('/api/garages/create', CREATE_BODY)).json();
    expect(fsRes).toEqual({ success: false, error: 'GARAGE_NAME_TAKEN' });

    const db = createTestD1();
    await seedD1Existing(db, 'جراج التسوية', '01999999999');
    d1State.db = db;
    const d1Res = await (await adminPost('/api/garages/create', CREATE_BODY)).json();
    expect(d1Res).toEqual(fsRes);
  });

  it('rejects a duplicate phone identically', async () => {
    seedExistingGarage('جراج آخر', '01000000001');
    const fsRes = await (await adminPost('/api/garages/create', CREATE_BODY)).json();
    expect(fsRes).toEqual({ success: false, error: 'GARAGE_PHONE_TAKEN' });

    const db = createTestD1();
    await seedD1Existing(db, 'جراج آخر', '01000000001');
    d1State.db = db;
    const d1Res = await (await adminPost('/api/garages/create', CREATE_BODY)).json();
    expect(d1Res).toEqual(fsRes);
  });

  it('replays the cached result for a repeated idempotency key identically', async () => {
    const fsFirst = await (await adminPost('/api/garages/create', CREATE_BODY)).json();
    const fsReplay = await (await adminPost('/api/garages/create', CREATE_BODY)).json();
    expect(fsReplay).toEqual(fsFirst);
    expect(fsReplay.id).toBe(fsFirst.id);

    const db = createTestD1();
    d1State.db = db;
    const d1First = await (await adminPost('/api/garages/create', CREATE_BODY)).json();
    const d1Replay = await (await adminPost('/api/garages/create', CREATE_BODY)).json();
    expect(d1Replay).toEqual(d1First);
    expect(d1Replay.id).toBe(d1First.id);
    const d1Count = await db.prepare('SELECT COUNT(*) AS n FROM garages').first() as any;
    expect(Number(d1Count.n)).toBe(1);
  });
});
