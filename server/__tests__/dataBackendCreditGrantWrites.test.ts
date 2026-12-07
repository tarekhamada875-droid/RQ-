/**
 * Phase 3 PR 8 — dual-backend parity for the admin credit money-movement
 * routes (manual paid grants with rate/override/commission/referral rules,
 * and out-of-flow corrections). Same fs-first-then-D1 comparison shape as
 * the PR 7 write-door tests.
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

const fetchAs = (token: string, method: string, path: string, body?: unknown) => api.fetch(new Request(`http://localhost${path}`, {
  method,
  headers: {
    Authorization: `Bearer ${token}`,
    ...(body !== undefined ? { 'content-type': 'application/json' } : {})
  },
  ...(body !== undefined ? { body: JSON.stringify(body) } : {})
}), workerEnv);

const adminPost = (path: string, body?: unknown) => fetchAs('valid-admin-token', 'POST', path, body);

const GARAGE_ID = 'bill-g';

const grantBody = {
  amount: 100,
  paymentAmountEgp: 100,
  paymentConfirmed: true,
  reason: 'Verified prepaid credit payment',
  idempotencyKey: 'grant-key-1'
};

function seedFirestoreGarage(fields: Record<string, unknown>) {
  mockDb.seed(`garages/${GARAGE_ID}`, { name: 'Prepaid test', billingModel: 'prepaid_credits', credits: 14, ...fields });
}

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

describe('Phase 3 PR 8 — dual-backend credit grant/correction write parity', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
  });

  it('grants at the default rate identically (balance, ledger, event, audit log, admin summary)', async () => {
    seedFirestoreGarage({});
    const fsRes = await (await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, grantBody)).json();
    expect(fsRes.success).toBe(true);
    expect(fsRes.data).toMatchObject({ garageId: GARAGE_ID, amount: 100, paymentAmountEgp: 100, balance: 114, referralAward: null });
    expect(typeof fsRes.data.entryId).toBe('string');
    const fsGarage = mockDb.records.get(`garages/${GARAGE_ID}`);
    expect(fsGarage.credits).toBe(114);
    expect(fsGarage.totalAdminRevenue).toBe(100);
    expect(fsGarage.lastCreditGrantAt).toBeTruthy();
    expect(fsGarage.firstPaidCreditGrantAt).toBeTruthy();
    expect([...mockDb.records.keys()].filter((path) => path.startsWith('credit_ledger/'))).toHaveLength(1);
    expect([...mockDb.records.entries()].filter(([path, value]: [string, any]) =>
      path.startsWith(`garages/${GARAGE_ID}/events/`) && value.eventType === 'prepaid_credit_grant_paid')).toHaveLength(1);
    expect([...mockDb.records.keys()].filter((path) => path.startsWith('activity_logs/'))).toHaveLength(1);
    expect(mockDb.records.get('admin_summary/global')).toMatchObject({ totalAdminRevenue: 100 });

    const db = createTestD1();
    await seedD1Garage(db, {});
    d1State.db = db;
    const d1Res = await (await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, grantBody)).json();
    expect(d1Res.success).toBe(true);
    expect(d1Res.data).toMatchObject({ garageId: GARAGE_ID, amount: 100, paymentAmountEgp: 100, balance: 114, referralAward: null });
    expect(typeof d1Res.data.entryId).toBe('string');
    const d1Garage = await getGarageDoc(db, GARAGE_ID);
    expect(Number(d1Garage?.credits)).toBe(114);
    expect(Number(d1Garage?.totalAdminRevenue)).toBe(100);
    expect(d1Garage?.lastCreditGrantAt).toBeTruthy();
    expect(d1Garage?.firstPaidCreditGrantAt).toBeTruthy();
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM credit_ledger')).toBe(1);
    expect(await countRows(db, "SELECT COUNT(*) AS n FROM events WHERE eventType = 'prepaid_credit_grant_paid'")).toBe(1);
    expect(await countRows(db, "SELECT COUNT(*) AS n FROM activity_logs WHERE actionType = 'credit_grant'")).toBe(1);
    const d1Summary = await getAdminSummary(db, 'global');
    expect(Number(d1Summary?.totalAdminRevenue)).toBe(100);
  });

  it('applies the global creditRate and lets the garage override win, identically', async () => {
    seedFirestoreGarage({});
    mockDb.seed('system_config/global', { creditRate: 2 });
    const fsRes = await (await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, { ...grantBody, idempotencyKey: 'grant-rate-2' })).json();
    expect(fsRes.data).toMatchObject({ amount: 200, balance: 214 });
    mockDb.seed(`garages/${GARAGE_ID}`, { name: 'Prepaid test', billingModel: 'prepaid_credits', credits: 214, creditRateOverride: 3, totalAdminRevenue: 100, firstPaidCreditGrantAt: new Date() });
    const fsOverride = await (await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, { ...grantBody, idempotencyKey: 'grant-override-3' })).json();
    expect(fsOverride.data).toMatchObject({ amount: 300, balance: 514 });

    const db = createTestD1();
    await seedD1Garage(db, {});
    await upsertSystemConfigFields(db, { creditRate: 2 });
    d1State.db = db;
    const d1Res = await (await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, { ...grantBody, idempotencyKey: 'grant-rate-2' })).json();
    expect(d1Res.data).toMatchObject({ amount: 200, balance: 214 });
    await seedD1Garage(db, { credits: 214, creditRateOverride: 3, totalAdminRevenue: 100, firstPaidCreditGrantAt: 1700000000000 });
    const d1Override = await (await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, { ...grantBody, idempotencyKey: 'grant-override-3' })).json();
    expect(d1Override.data).toMatchObject({ amount: 300, balance: 514 });
  });

  it('awards the referral reward exactly once, identically', async () => {
    seedFirestoreGarage({ referredByGarageId: 'ref-g' });
    mockDb.seed('garages/ref-g', { name: 'Referrer', billingModel: 'prepaid_credits', credits: 3 });
    const fsFirst = await (await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, { ...grantBody, paymentAmountEgp: 500, amount: 500, idempotencyKey: 'grant-qualify-1' })).json();
    expect(fsFirst.data).toMatchObject({ balance: 514 });
    expect(fsFirst.data.referralAward).toMatchObject({ garageId: 'ref-g', amount: 10 });
    expect(mockDb.records.get('garages/ref-g')?.credits).toBe(13);
    expect(mockDb.records.get(`credit_referral_awards/${GARAGE_ID}`)).toMatchObject({ referredGarageId: GARAGE_ID, referrerGarageId: 'ref-g', amount: 10, status: 'awarded' });
    const second = await (await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, { ...grantBody, paymentAmountEgp: 500, amount: 500, idempotencyKey: 'grant-qualify-2' })).json();
    expect(second.data.referralAward).toBeNull();
    expect(mockDb.records.get('garages/ref-g')?.credits).toBe(13);
    expect([...mockDb.records.keys()].filter((path) => path.startsWith('credit_ledger/'))).toHaveLength(3);

    const db = createTestD1();
    await seedD1Garage(db, { referredByGarageId: 'ref-g' });
    await insertGarage(db, { id: 'ref-g', name: 'Referrer', billingModel: 'prepaid_credits', credits: 3 });
    d1State.db = db;
    const d1First = await (await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, { ...grantBody, paymentAmountEgp: 500, amount: 500, idempotencyKey: 'grant-qualify-1' })).json();
    expect(d1First.data).toMatchObject({ balance: 514 });
    expect(d1First.data.referralAward).toMatchObject({ garageId: 'ref-g', amount: 10 });
    expect(Number((await getGarageDoc(db, 'ref-g'))?.credits)).toBe(13);
    const marker = await db.prepare('SELECT * FROM credit_referral_awards WHERE id = ?').bind(GARAGE_ID).first() as any;
    expect(marker).toMatchObject({ referredGarageId: GARAGE_ID, referrerGarageId: 'ref-g', amount: 10, status: 'awarded' });
    const d1Second = await (await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, { ...grantBody, paymentAmountEgp: 500, amount: 500, idempotencyKey: 'grant-qualify-2' })).json();
    console.log('D1SECOND', JSON.stringify(d1Second));
    expect(d1Second.data.referralAward).toBeNull();
    expect(Number((await getGarageDoc(db, 'ref-g'))?.credits)).toBe(13);
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM credit_ledger')).toBe(3);
  });

  it('replays idempotently and rejects a reused key with a different request, identically', async () => {
    seedFirestoreGarage({});
    const fsFirst = await (await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, grantBody)).json();
    const fsReplay = await (await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, grantBody)).json();
    expect(fsReplay).toEqual(fsFirst);
    expect(mockDb.records.get(`garages/${GARAGE_ID}`)?.credits).toBe(114);
    expect([...mockDb.records.keys()].filter((path) => path.startsWith('credit_ledger/'))).toHaveLength(1);
    const fsReuse = await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, { ...grantBody, paymentAmountEgp: 200, amount: 200 });
    expect(fsReuse.status).toBe(409);

    const db = createTestD1();
    await seedD1Garage(db, {});
    d1State.db = db;
    const d1First = await (await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, grantBody)).json();
    const d1Replay = await (await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, grantBody)).json();
    expect(d1Replay).toEqual(d1First);
    expect(Number((await getGarageDoc(db, GARAGE_ID))?.credits)).toBe(114);
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM credit_ledger')).toBe(1);
    const d1Reuse = await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, { ...grantBody, paymentAmountEgp: 200, amount: 200 });
    expect(d1Reuse.status).toBe(fsReuse.status);
  });

  it('rejects non-prepaid garages identically', async () => {
    mockDb.seed(`garages/${GARAGE_ID}`, { name: 'Legacy', billingModel: 'subscription', balance: 9 });
    const fsRes = await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, grantBody);
    expect(fsRes.status).toBe(409);
    expect(((await fsRes.json()) as any).error).toBe('GARAGE_NOT_PREPAID');

    const db = createTestD1();
    await insertGarage(db, { id: GARAGE_ID, name: 'Legacy', billingModel: 'subscription' });
    d1State.db = db;
    const d1Res = await adminPost(`/api/garages/${GARAGE_ID}/credit-grants`, grantBody);
    expect(d1Res.status).toBe(409);
    expect(((await d1Res.json()) as any).error).toBe('GARAGE_NOT_PREPAID');
  });

  it('applies out-of-flow corrections identically (add, remove, refuse to overdraw)', async () => {
    seedFirestoreGarage({});
    const fsAdd = await (await adminPost(`/api/garages/${GARAGE_ID}/credit-corrections`, { amount: 5, reason: 'Fix double charge', idempotencyKey: 'corr-add-1' })).json();
    expect(fsAdd.success).toBe(true);
    expect(fsAdd.data).toMatchObject({ garageId: GARAGE_ID, amount: 5, balance: 19 });
    expect(typeof fsAdd.data.entryId).toBe('string');
    expect(mockDb.records.get(`garages/${GARAGE_ID}`)?.credits).toBe(19);
    expect([...mockDb.records.entries()].find(([path]) => path.startsWith('credit_ledger/'))?.[1]).toMatchObject({ kind: 'correction_delta', amount: 5, source: 'admin_correction' });
    expect([...mockDb.records.keys()].filter((path) => path.startsWith('activity_logs/'))).toHaveLength(1);
    const fsOverdraw = await adminPost(`/api/garages/${GARAGE_ID}/credit-corrections`, { amount: -100, reason: 'Bad fix', idempotencyKey: 'corr-overdraw' });
    expect(fsOverdraw.status).toBe(409);

    const db = createTestD1();
    await seedD1Garage(db, {});
    d1State.db = db;
    const d1Add = await (await adminPost(`/api/garages/${GARAGE_ID}/credit-corrections`, { amount: 5, reason: 'Fix double charge', idempotencyKey: 'corr-add-1' })).json();
    expect(d1Add.success).toBe(true);
    expect(d1Add.data).toMatchObject({ garageId: GARAGE_ID, amount: 5, balance: 19 });
    expect(typeof d1Add.data.entryId).toBe('string');
    expect(Number((await getGarageDoc(db, GARAGE_ID))?.credits)).toBe(19);
    const ledgerRow = await db.prepare('SELECT kind, amount, source FROM credit_ledger LIMIT 1').first() as any;
    expect(ledgerRow).toMatchObject({ kind: 'correction_delta', amount: 5, source: 'admin_correction' });
    expect(await countRows(db, "SELECT COUNT(*) AS n FROM activity_logs WHERE actionType = 'credit_correction'")).toBe(1);
    const d1Overdraw = await adminPost(`/api/garages/${GARAGE_ID}/credit-corrections`, { amount: -100, reason: 'Bad fix', idempotencyKey: 'corr-overdraw' });
    expect(d1Overdraw.status).toBe(409);
  });
});
