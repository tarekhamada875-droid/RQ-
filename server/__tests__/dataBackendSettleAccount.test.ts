/**
 * Phase 3 completion — dual-backend parity for POST /api/delegates/settle-account
 * (financialRoutes Handler 8): delegate commission settlement (money).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { installD1BackendEnv, type D1BackendTestState, installWorkerTestSessionHeaders } from '../workerTestD1';
import { createTestD1 } from '../db/testD1';
import { insertDelegate } from '../db/repos/delegates';

import { api } from '../api';
const d1State: D1BackendTestState = { db: null };
installWorkerTestSessionHeaders(api as any, d1State);
installD1BackendEnv(api as any, d1State);

const workerEnv = { BACKEND_OPERATOR_TOKEN: 'test-operator-token-32-chars-long!!' };

const adminPost = (path: string, body: unknown, headers: Record<string, string> = {}) => api.fetch(new Request(`http://localhost${path}`, {
  method: 'POST',
  headers: { Authorization: 'Bearer valid-admin-token', 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body)
}), workerEnv);

const T0 = new Date('2026-12-01T10:00:00.000Z').getTime();

async function seedD1Delegate(db: NonNullable<D1BackendTestState['db']>, id: string, totalRechargedAmount: number, totalCommissionEarned = 0) {
  await insertDelegate(db, {
    id,
    name: 'مندوب تسوية',
    phone: '01000000001',
    status: null,
    totalCommissionEarned,
    totalRechargedAmount,
    createdAt: T0,
    updatedAt: T0
  });
}

describe('Phase 3 completion — dual-backend settle-account parity', () => {
  beforeEach(() => {
    d1State.db = null;
  });

  it('settles a delegate commission identically', async () => {
    // Firebase erasure PR 2 (2026-12-08): settle-account is D1-only; the fs
    // leg's pinned expectations are asserted directly below.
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
    const key = '33333333-3333-4333-8333-333333333333';
    const db = createTestD1();
    await seedD1Delegate(db, 'del-a', 300);
    d1State.db = db;
    const firstRes = await (await adminPost('/api/delegates/settle-account', { id: 'del-a', idempotencyKey: key })).json();
    expect(firstRes.success).toBe(true);
    const d1Replay = await (await adminPost('/api/delegates/settle-account', { id: 'del-a', idempotencyKey: key })).json();
    expect(d1Replay.success).toBe(true);
    expect(d1Replay.settlementId).toBe(firstRes.settlementId);
  });

  it('preserves lifetime earnings when settling a legacy unpaid balance', async () => {
    const db = createTestD1();
    await seedD1Delegate(db, 'del-legacy', 50, 0);
    d1State.db = db;
    const response = await (await adminPost('/api/delegates/settle-account', {
      id: 'del-legacy',
      idempotencyKey: '44444444-4444-4444-8444-444444444444'
    })).json();
    expect(response.success).toBe(true);

    const delegate = await db.prepare('SELECT totalCommissionEarned, totalRechargedAmount FROM delegates WHERE id = ?')
      .bind('del-legacy').first() as any;
    expect(Number(delegate.totalCommissionEarned)).toBe(50);
    expect(Number(delegate.totalRechargedAmount)).toBe(0);
  });

  it('answers 409 for zero unsettled commission identically', async () => {
    const db = createTestD1();
    await seedD1Delegate(db, 'del-zero', 0);
    d1State.db = db;
    const d1Res = await (await adminPost('/api/delegates/settle-account', { id: 'del-zero', idempotencyKey: '55555555-5555-4555-8555-555555555555' })).json();

    expect(d1Res).toEqual({ success: false, error: 'NO_UNSETTLED_COMMISSION' });
  });

  it('requires an idempotency key identically', async () => {
    const db = createTestD1();
    await seedD1Delegate(db, 'del-a', 300);
    d1State.db = db;
    const d1Res = await (await adminPost('/api/delegates/settle-account', { id: 'del-a' })).json();

    expect(d1Res).toEqual({ success: false, error: 'IDEMPOTENCY_KEY_REQUIRED' });
  });
});
