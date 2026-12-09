/**
 * Phase 3 PR 8 — credit grant/correction writes (D1-only after Firebase erasure).
 *
 * Firebase erasure PR 2 batch 7 (2026-12-08): the fs leg was deleted;
 * the D1 leg is the only leg. Pinned values from the deleted fs leg are
 * preserved as literal assertions.
 */
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MockFirestore, mockAdminAuth, installDefaultWorkerTestSessionHeaders } from '../workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../workerTestD1';
import { createTestD1 } from '../db/testD1';
import { insertGarage, getGarageDoc } from '../db/repos/garages';
import { upsertSystemConfigFields } from '../db/repos/systemConfig';
import { getAdminSummary } from '../db/repos/adminSummary';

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

const adminPost = (path: string, body?: unknown) => api.fetch(new Request(`http://localhost${path}`, {
  method: 'POST',
  headers: { Authorization: 'Bearer valid-admin-token', 'content-type': 'application/json' },
  body: JSON.stringify(body)
}), workerEnv);

const GARAGE_ID = 'bill-g';

const grantBody = {
  amount: 100, paymentAmountEgp: 100, paymentConfirmed: true,
  reason: 'Verified prepaid credit payment', idempotencyKey: 'grant-key-1'
};

async function seedD1Garage(db: NonNullable<D1BackendTestState['db']>, fields: Record<string, unknown>) {
  await db.prepare('DELETE FROM garages WHERE id = ?').bind(GARAGE_ID).run();
  await insertGarage(db, { id: GARAGE_ID, name: 'Prepaid test', billingModel: 'prepaid_credits', credits: null });
  const assignable: Record<string, unknown> = { credits: 14, ...fields };
  const columns = Object.keys(assignable);
  await db.prepare(
    `UPDATE garages SET ${columns.map((column) => `${column} = ?`).join(', ')} WHERE id = ?`
  ).bind(...columns.map((column) => assignable[column] ?? null), GARAGE_ID).run();
}

async function countRows(db: NonNullable<D1BackendTestState['db']>, sql: string, ...params: unknown[]): Promise<number> {
  const row = await db.prepare(sql).bind(...params).first() as any;
  return Number(row?.n ?? 0);
}

describe('Phase 3 PR 8 — credit grant/correction writes (D1-only)', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
  });

  it('grants at the default rate (balance, ledger, event, audit log, admin summary)', async () => {
    const db = createTestD1();
    await seedD1Garage(db, {});
    d1State.db = db;
    const res = await (await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, grantBody)).json();
    expect(res.success).toBe(true);
    expect(res.data).toMatchObject({ garageId: GARAGE_ID, amount: 100, paymentAmountEgp: 100, balance: 114, referralAward: null });
    expect(typeof res.data.entryId).toBe('string');
    const garage = await getGarageDoc(db, GARAGE_ID);
    expect(Number(garage?.credits)).toBe(114);
    expect(Number(garage?.totalAdminRevenue)).toBe(100);
    expect(garage?.lastCreditGrantAt).toBeTruthy();
    expect(garage?.firstPaidCreditGrantAt).toBeTruthy();
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM credit_ledger')).toBe(1);
    expect(await countRows(db, "SELECT COUNT(*) AS n FROM events WHERE eventType = 'prepaid_credit_grant_paid'")).toBe(1);
    expect(await countRows(db, "SELECT COUNT(*) AS n FROM activity_logs WHERE actionType = 'credit_grant'")).toBe(1);
    const summary = await getAdminSummary(db, 'global');
    expect(Number(summary?.totalAdminRevenue)).toBe(100);
  });

  it('applies the global creditRate and lets the garage override win', async () => {
    const db = createTestD1();
    await seedD1Garage(db, {});
    await upsertSystemConfigFields(db, { creditRate: 2 });
    d1State.db = db;
    const res = await (await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, { ...grantBody, idempotencyKey: 'grant-rate-2' })).json();
    expect(res.data).toMatchObject({ amount: 200, balance: 214 });
    await seedD1Garage(db, { credits: 214, creditRateOverride: 3, totalAdminRevenue: 100, firstPaidCreditGrantAt: 1700000000000 });
    const override = await (await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, { ...grantBody, idempotencyKey: 'grant-override-3' })).json();
    expect(override.data).toMatchObject({ amount: 300, balance: 514 });
  });

  it('awards the referral reward exactly once', async () => {
    const db = createTestD1();
    await seedD1Garage(db, { referredByGarageId: 'ref-g' });
    await insertGarage(db, { id: 'ref-g', name: 'Referrer', billingModel: 'prepaid_credits', credits: 3 });
    d1State.db = db;
    const first = await (await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, { ...grantBody, paymentAmountEgp: 500, amount: 500, idempotencyKey: 'grant-qualify-1' })).json();
    expect(first.data).toMatchObject({ balance: 514 });
    expect(first.data.referralAward).toMatchObject({ garageId: 'ref-g', amount: 10 });
    expect(Number((await getGarageDoc(db, 'ref-g'))?.credits)).toBe(13);
    const marker = await db.prepare('SELECT * FROM credit_referral_awards WHERE id = ?').bind(GARAGE_ID).first() as any;
    expect(marker).toMatchObject({ referredGarageId: GARAGE_ID, referrerGarageId: 'ref-g', amount: 10, status: 'awarded' });
    const second = await (await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, { ...grantBody, paymentAmountEgp: 500, amount: 500, idempotencyKey: 'grant-qualify-2' })).json();
    expect(second.data.referralAward).toBeNull();
    expect(Number((await getGarageDoc(db, 'ref-g'))?.credits)).toBe(13);
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM credit_ledger')).toBe(3);
  });

  it('replays idempotently and rejects a reused key with a different request', async () => {
    const db = createTestD1();
    await seedD1Garage(db, {});
    d1State.db = db;
    const first = await (await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, grantBody)).json();
    const replay = await (await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, grantBody)).json();
    expect(replay).toEqual(first);
    expect(Number((await getGarageDoc(db, GARAGE_ID))?.credits)).toBe(114);
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM credit_ledger')).toBe(1);
    const reuse = await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, { ...grantBody, paymentAmountEgp: 200, amount: 200 });
    expect(reuse.status).toBe(409);
  });

  it('rejects non-prepaid garages', async () => {
    const db = createTestD1();
    await insertGarage(db, { id: GARAGE_ID, name: 'Legacy', billingModel: 'subscription' });
    d1State.db = db;
    const res = await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, grantBody);
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).error).toBe('GARAGE_NOT_PREPAID');
  });

  it('applies out-of-flow corrections (add, remove, refuse to overdraw)', async () => {
    const db = createTestD1();
    await seedD1Garage(db, {});
    d1State.db = db;
    const add = await (await adminPost(`/api/garages/${GARAGE_ID}/credit-corrections`, { amount: 5, reason: 'Fix double charge', idempotencyKey: 'corr-add-1' })).json();
    expect(add.success).toBe(true);
    expect(add.data).toMatchObject({ garageId: GARAGE_ID, amount: 5, balance: 19 });
    expect(typeof add.data.entryId).toBe('string');
    expect(Number((await getGarageDoc(db, GARAGE_ID))?.credits)).toBe(19);
    const ledgerRow = await db.prepare('SELECT kind, amount, source FROM credit_ledger LIMIT 1').first() as any;
    expect(ledgerRow).toMatchObject({ kind: 'correction_delta', amount: 5, source: 'admin_correction' });
    expect(await countRows(db, "SELECT COUNT(*) AS n FROM activity_logs WHERE actionType = 'credit_correction'")).toBe(1);
    const overdraw = await adminPost(`/api/garages/${GARAGE_ID}/credit-corrections`, { amount: -100, reason: 'Bad fix', idempotencyKey: 'corr-overdraw' });
    expect(overdraw.status).toBe(409);
  });
});
