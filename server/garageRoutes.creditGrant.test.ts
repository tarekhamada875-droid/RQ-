/**
 * Credit money-movement route behaviors that need a full app + D1 (D1-only
 * after Firebase erasure PR 2 batch 7): delegate commission on first paid
 * grants, per-garage credit-rate overrides, and the garage-doc grant stamp.
 * The pure grant/correction door contracts live in
 * server/__tests__/dataBackendCreditGrantWrites.test.ts.
 */
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MockFirestore, mockAdminAuth, installDefaultWorkerTestSessionHeaders } from './workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from './workerTestD1';
import { createTestD1 } from './db/testD1';
import { insertGarage, getGarageDoc } from './db/repos/garages';
import { insertDelegate, getDelegate } from './db/repos/delegates';
import { upsertSystemConfigFields } from './db/repos/systemConfig';

const mockDb = new MockFirestore();
const d1State: D1BackendTestState = { db: null };

vi.mock('./firebaseAdmin', () => ({
  get adminDb() { return mockDb; }, adminAuth: mockAdminAuth, firebaseConfig: {}, initializeFirebaseAdmin: () => {},
  isFirebaseAdminInitialized: () => true,
  FieldValue: { increment: (v: number) => ({ __op: 'increment', value: v }), delete: () => ({ __op: 'delete' }) },
}));

import { api } from './api';
installDefaultWorkerTestSessionHeaders(api as any, mockDb, d1State);
installD1BackendEnv(api as any, d1State);

const workerEnv = { BACKEND_OPERATOR_TOKEN: 'test-operator-token-32-chars-long!!' };

const GARAGE_ID = 'garage-1';

const adminPost = (path: string, body?: unknown) => api.fetch(new Request(`http://localhost${path}`, {
  method: 'POST',
  headers: { Authorization: 'Bearer valid-admin-token', 'content-type': 'application/json' },
  body: JSON.stringify(body)
}), workerEnv);

function grantBody(amount: number, idempotencyKey: string) {
  return {
    paymentConfirmed: true,
    reason: 'تأكيد دفع اختبار',
    amount,
    paymentAmountEgp: amount,
    idempotencyKey
  };
}

async function seedGarage(db: NonNullable<D1BackendTestState['db']>, fields: Record<string, unknown> = {}) {
  await insertGarage(db, { id: GARAGE_ID, name: 'جراج الاختبار', billingModel: 'prepaid_credits', credits: null });
  const assignable: Record<string, unknown> = { credits: 0, ...fields };
  const columns = Object.keys(assignable);
  await db.prepare(
    `UPDATE garages SET ${columns.map((column) => `${column} = ?`).join(', ')} WHERE id = ?`
  ).bind(...columns.map((column) => assignable[column] ?? null), GARAGE_ID).run();
}

async function countRows(db: NonNullable<D1BackendTestState['db']>, sql: string, ...params: unknown[]): Promise<number> {
  const row = await db.prepare(sql).bind(...params).first() as any;
  return Number(row?.n ?? 0);
}

describe('first paid credit grant delegate commission (D1)', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
  });

  it('records exactly one 100 EGP commission and updates lifetime and unsettled totals', async () => {
    const db = createTestD1();
    await seedGarage(db, { createdByDelegateId: 'delegate-1' });
    await insertDelegate(db, { id: 'delegate-1', name: 'مندوب', totalCommissionEarned: 0, totalRechargedAmount: 0 });
    d1State.db = db;
    const first = await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, grantBody(500, 'grant-first'));
    expect(first.status).toBe(200);
    const delegate = await getDelegate(db, 'delegate-1');
    expect(Number(delegate?.totalCommissionEarned)).toBe(100);
    expect(Number(delegate?.totalRechargedAmount)).toBe(100);

    const commissionEvents = await db.prepare(
      "SELECT idempotencyKey, aggregateType, aggregateId, payloadJson FROM events WHERE eventType = 'commission_earned'"
    ).all() as any;
    expect(commissionEvents.results).toHaveLength(1);
    expect(commissionEvents.results[0]).toMatchObject({
      aggregateType: 'delegate',
      aggregateId: 'delegate-1',
      idempotencyKey: 'grant-first:commission'
    });
    expect(JSON.parse(commissionEvents.results[0].payloadJson)).toMatchObject({
      delegateId: 'delegate-1',
      commissionAmount: 100
    });

    // A second qualifying grant within the 30-day window (different
    // idempotency key) pays no second commission.
    const second = await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, grantBody(50, 'grant-second'));
    expect(second.status).toBe(200);
    const delegateAfter = await getDelegate(db, 'delegate-1');
    expect(Number(delegateAfter?.totalCommissionEarned)).toBe(100);
    expect(Number(delegateAfter?.totalRechargedAmount)).toBe(100);
    expect(await countRows(db, "SELECT COUNT(*) AS n FROM events WHERE eventType = 'commission_earned'")).toBe(1);
  });

  it('does not award commission to garages without a delegate owner', async () => {
    const db = createTestD1();
    await seedGarage(db);
    d1State.db = db;
    const response = await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, grantBody(500, 'grant-no-delegate'));
    expect(response.status).toBe(200);
    expect(await countRows(db, "SELECT COUNT(*) AS n FROM events WHERE eventType = 'commission_earned'")).toBe(0);
  });

  it('rolls back a first paid grant when its recorded delegate is missing', async () => {
    const db = createTestD1();
    await seedGarage(db, { createdByDelegateId: 'delegate-1' });
    d1State.db = db;
    const response = await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, grantBody(500, 'grant-missing-delegate'));
    expect(response.status).toBe(409);
    expect(((await response.json()) as any)).toMatchObject({ success: false, error: 'DELEGATE_NOT_FOUND' });
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM credit_ledger')).toBe(0);
    expect(Number((await getGarageDoc(db, GARAGE_ID))?.credits)).toBe(0);
  });

  it('stamps lastCreditGrantAt on the garage doc so the dashboard badge can read it without an activity_logs subscription', async () => {
    // Audit ref: Option 2 ("buzzer on the microwave"), 2026-11-08.
    // The Worker must mirror the activity_log 'credit_grant' timestamp onto
    // the garage doc in the SAME transaction that writes the activity_log.
    // Otherwise the client can't tear down its always-on activity_logs
    // listener (the badge would stop firing).
    const db = createTestD1();
    await seedGarage(db);
    d1State.db = db;
    const response = await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, grantBody(500, 'grant-stamp'));
    expect(response.status).toBe(200);
    const garage = await getGarageDoc(db, GARAGE_ID);
    expect(garage?.lastCreditGrantAt).toBeTruthy();
    expect(garage?.lastCreditGrantAt).toBeInstanceOf(Date);
  });
});

describe('per-garage credit rate override in the grant transaction (owner decision 2026-11-18)', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
  });

  it('converts EGP with the garage creditRateOverride when one is pinned', async () => {
    const db = createTestD1();
    await seedGarage(db, { creditRateOverride: 2 });
    d1State.db = db;
    const response = await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, grantBody(100, 'grant-override'));
    expect(response.status).toBe(200);
    // 100 EGP x 2 credits/EGP = 200 credits, regardless of the global rate.
    expect(((await response.json()) as any).data).toMatchObject({ amount: 200, balance: 200 });
  });

  it('falls back to the global system_config rate when the garage has no override', async () => {
    const db = createTestD1();
    await seedGarage(db);
    await upsertSystemConfigFields(db, { creditRate: 2 });
    d1State.db = db;
    const response = await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, grantBody(100, 'grant-global-fallback'));
    expect(response.status).toBe(200);
    expect(((await response.json()) as any).data).toMatchObject({ amount: 200, balance: 200 });
  });

  it('rejects a corrupt override instead of granting with a broken rate', async () => {
    const db = createTestD1();
    await seedGarage(db, { creditRateOverride: 0 });
    d1State.db = db;
    const response = await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, grantBody(100, 'grant-bad-override'));
    expect(response.status).toBe(400);
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM credit_ledger')).toBe(0);
    expect(Number((await getGarageDoc(db, GARAGE_ID))?.credits)).toBe(0);
  });
});
