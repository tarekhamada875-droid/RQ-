/**
 * Phase 3 PR 7 — the delegate → admin credit-request flow (create, admin
 * queue with credits preview, approve with the full money path, reject with
 * lock release). Firebase erasure PR 2 batch 8: D1 is the only backend, so
 * the parity legs are collapsed onto the D1 assertions with pinned values.
 */
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MockFirestore, mockAdminAuth, installDefaultWorkerTestSessionHeaders } from '../workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../workerTestD1';
import { createTestD1 } from '../db/testD1';
import { insertGarage, getGarageDoc } from '../db/repos/garages';
import { insertDelegate, getDelegate } from '../db/repos/delegates';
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

const delegatePost = (path: string, body?: unknown) => fetchAs('valid-delegate-token', 'POST', path, body);
const delegateGet = (path: string) => fetchAs('valid-delegate-token', 'GET', path);
const adminGet = (path: string) => fetchAs('valid-admin-token', 'GET', path);
const adminPost = (path: string, body?: unknown) => fetchAs('valid-admin-token', 'POST', path, body);

const DELEGATE_ID = 'delegate-uid';

async function seedD1(db: NonNullable<D1BackendTestState['db']>) {
  await insertGarage(db, { id: 'g1', name: 'Garage One', billingModel: 'prepaid_credits' });
  await db.prepare(
    'UPDATE garages SET credits = ?, totalAdminRevenue = ?, createdByDelegateId = ? WHERE id = ?'
  ).bind(2, 0, DELEGATE_ID, 'g1').run();
  await insertDelegate(db, {
    id: DELEGATE_ID,
    name: 'مندوب الشحن',
    phone: '01000000001',
    status: null,
    totalCommissionEarned: 0,
    totalRechargedAmount: 0,
    createdAt: new Date('2026-11-01T10:00:00.000Z').getTime()
  });
}

/** ids, timestamps and the admin-only preview differ per view — compare the stable shape. */
function normalizeRequest(r: Record<string, unknown>): Record<string, unknown> {
  const { id, createdAt, reviewedAt, creditsPreview, ...rest } = r;
  return rest;
}

async function createRequest(): Promise<string> {
  const res = await (await delegatePost('/api/delegates/credit-requests', { garageId: 'g1', amount: 600 })).json();
  expect(res.success).toBe(true);
  expect(typeof res.id).toBe('string');
  return res.id;
}

describe('Phase 3 PR 7 — credit-request write flow (D1)', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
  });

  it('creates a request, enforces one-pending-per-garage, and lists with the credits preview', async () => {
    const db = createTestD1();
    await seedD1(db);
    d1State.db = db;
    const id = await createRequest();
    expect(typeof id).toBe('string');
    const dup = await (await delegatePost('/api/delegates/credit-requests', { garageId: 'g1', amount: 600 })).json();
    expect(dup).toEqual({ success: false, error: 'PENDING_REQUEST_EXISTS' });
    const delList = await (await delegateGet('/api/delegates/credit-requests')).json();
    expect(delList.requests.map(normalizeRequest)).toEqual([
      expect.objectContaining({ garageId: 'g1', delegateId: DELEGATE_ID, amount: 600, status: 'pending' })
    ]);
    const adminList = await (await adminGet('/api/admin/credit-requests?status=pending')).json();
    expect(adminList.hasMore).toBe(false);
    expect(adminList.requests.map((r: Record<string, unknown>) => normalizeRequest(r))).toEqual(
      delList.requests.map((r: Record<string, unknown>) => normalizeRequest(r))
    );
    expect(adminList.requests[0]).toMatchObject(normalizeRequest(delList.requests[0]));
    expect(adminList.requests[0].creditsPreview).toBe(600);
  });

  it('approves with the full money path (grant, commission, admin summary, lock release)', async () => {
    const db = createTestD1();
    await seedD1(db);
    d1State.db = db;
    const id = await createRequest();
    const approve = await (await adminPost(`/api/admin/credit-requests/${id}/approve`)).json();
    expect(approve).toEqual({
      success: true,
      credits: 602,
      creditsGranted: 600,
      paymentAmountEgp: 600,
      commissionGranted: true,
      commissionAmount: 100,
      referralAward: null
    });
    const reApprove = await (await adminPost(`/api/admin/credit-requests/${id}/approve`)).json();
    expect(reApprove).toEqual({ success: false, error: 'CREDIT_REQUEST_ALREADY_PROCESSED' });
    const garage = await getGarageDoc(db, 'g1');
    expect(garage?.credits).toBe(602);
    expect(garage?.totalAdminRevenue).toBe(600);
    expect(garage?.lastCommissionGrantAt).toBeTruthy();
    const delegate = await getDelegate(db, DELEGATE_ID);
    expect(Number(delegate?.totalCommissionEarned)).toBe(100);
    expect(Number(delegate?.totalRechargedAmount)).toBe(100);
    const summary = await getAdminSummary(db, 'global');
    expect(Number(summary?.totalAdminRevenue)).toBe(600);
    // Lock release: the garage can request again after approval.
    expect(typeof await createRequest()).toBe('string');
  });

  it('rejects and releases the lock', async () => {
    const db = createTestD1();
    await seedD1(db);
    d1State.db = db;
    const id = await createRequest();
    const reject = await (await adminPost(`/api/admin/credit-requests/${id}/reject`)).json();
    expect(reject).toEqual({ success: true });
    const reReject = await (await adminPost(`/api/admin/credit-requests/${id}/reject`)).json();
    expect(reReject).toEqual({ success: false, error: 'CREDIT_REQUEST_ALREADY_PROCESSED' });
    const list = await (await delegateGet('/api/delegates/credit-requests')).json();
    expect(list.requests[0].status).toBe('rejected');
    expect(typeof await createRequest()).toBe('string');
    const missing = await (await adminPost('/api/admin/credit-requests/ghost/reject')).json();
    expect(missing).toEqual({ success: false, error: 'CREDIT_REQUEST_NOT_FOUND' });
  });
});
