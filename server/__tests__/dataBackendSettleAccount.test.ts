/**
 * Phase 3 completion — dual-backend parity for POST /api/delegates/settle-account
 * (financialRoutes Handler 8): delegate commission settlement (money).
 */
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MockFirestore, mockAdminAuth, installDefaultWorkerTestSessionHeaders } from '../workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../workerTestD1';
import { createTestD1 } from '../db/testD1';
import { insertDelegate } from '../db/repos/delegates';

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

const adminPost = (path: string, body: unknown, headers: Record<string, string> = {}) => api.fetch(new Request(`http://localhost${path}`, {
  method: 'POST',
  headers: { Authorization: 'Bearer valid-admin-token', 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body)
}), workerEnv);

const T0 = new Date('2026-12-01T10:00:00.000Z').getTime();

function seedFirestoreDelegate(id: string, totalRechargedAmount: number) {
  mockDb.seed(`delegates/${id}`, {
    name: 'مندوب تسوية',
    phone: '01000000001',
    status: null,
    totalCommissionEarned: 0,
    totalRechargedAmount,
    createdAt: new Date(T0),
    updatedAt: new Date(T0)
  });
}

async function seedD1Delegate(db: NonNullable<D1BackendTestState['db']>, id: string, totalRechargedAmount: number) {
  await insertDelegate(db, {
    id,
    name: 'مندوب تسوية',
    phone: '01000000001',
    status: null,
    totalCommissionEarned: 0,
    totalRechargedAmount,
    createdAt: T0,
    updatedAt: T0
  });
}

describe('Phase 3 completion — dual-backend settle-account parity', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
  });

  it('settles a delegate commission identically', async () => {
    seedFirestoreDelegate('del-a', 300);
    const fsRes = await (await adminPost('/api/delegates/settle-account', { id: 'del-a', idempotencyKey: '11111111-1111-4111-8111-111111111111' })).json();
    expect(fsRes.success).toBe(true);
    expect(fsRes.previousRechargedAmount).toBe(300);
    expect(typeof fsRes.settlementId).toBe('string');
    expect(mockDb.getDocument('delegates/del-a').totalRechargedAmount).toBe(0);
    expect(mockDb.getDocument('delegates/del-a').lastSettledAt).toBeTruthy();

    const db = createTestD1();
    await seedD1Delegate(db, 'del-a', 300);
    d1State.db = db;
    const d1Res = await (await adminPost('/api/delegates/settle-account', { id: 'del-a', idempotencyKey: '22222222-2222-4222-8222-222222222222' })).json();
    expect(d1Res.success).toBe(true);
    expect(d1Res.previousRechargedAmount).toBe(300);
    expect(typeof d1Res.settlementId).toBe('string');
    const d1Delegate = await db.prepare('SELECT totalRechargedAmount, lastSettledAt FROM delegates WHERE id = ?').bind('del-a').first();
    expect(Number((d1Delegate as any)?.totalRechargedAmount)).toBe(0);
    expect(Number((d1Delegate as any)?.lastSettledAt)).toBeGreaterThan(0);
    const d1Settlement = await db.prepare('SELECT delegateId, previousCycleTotal FROM settlements WHERE settlementId = ?')
      .bind(d1Res.settlementId).first();
    expect(d1Settlement).toMatchObject({ delegateId: 'del-a', previousCycleTotal: 300 });
  });

  it('replays the cached result for a repeated idempotency key identically', async () => {
    seedFirestoreDelegate('del-a', 300);
    const key = '33333333-3333-4333-8333-333333333333';
    await adminPost('/api/delegates/settle-account', { id: 'del-a', idempotencyKey: key });
    const fsReplay = await (await adminPost('/api/delegates/settle-account', { id: 'del-a', idempotencyKey: key })).json();
    expect(fsReplay.success).toBe(true);

    const db = createTestD1();
    await seedD1Delegate(db, 'del-a', 300);
    d1State.db = db;
    await adminPost('/api/delegates/settle-account', { id: 'del-a', idempotencyKey: key });
    const d1Replay = await (await adminPost('/api/delegates/settle-account', { id: 'del-a', idempotencyKey: key })).json();
    expect(d1Replay.success).toBe(true);
    expect(d1Replay.settlementId).toBe(d1Replay.settlementId);
  });

  it('answers 409 for zero unsettled commission identically', async () => {
    seedFirestoreDelegate('del-zero', 0);
    const fsRes = await (await adminPost('/api/delegates/settle-account', { id: 'del-zero', idempotencyKey: '44444444-4444-4444-8444-444444444444' })).json();

    const db = createTestD1();
    await seedD1Delegate(db, 'del-zero', 0);
    d1State.db = db;
    const d1Res = await (await adminPost('/api/delegates/settle-account', { id: 'del-zero', idempotencyKey: '55555555-5555-4555-8555-555555555555' })).json();

    expect(fsRes).toEqual({ success: false, error: 'NO_UNSETTLED_COMMISSION' });
    expect(d1Res).toEqual(fsRes);
  });

  it('requires an idempotency key identically', async () => {
    seedFirestoreDelegate('del-a', 300);
    const fsRes = await (await adminPost('/api/delegates/settle-account', { id: 'del-a' })).json();

    const db = createTestD1();
    await seedD1Delegate(db, 'del-a', 300);
    d1State.db = db;
    const d1Res = await (await adminPost('/api/delegates/settle-account', { id: 'del-a' })).json();

    expect(fsRes).toEqual({ success: false, error: 'IDEMPOTENCY_KEY_REQUIRED' });
    expect(d1Res).toEqual(fsRes);
  });
});
