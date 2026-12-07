/**
 * Phase 3 PR 7 — dual-backend parity for the delegate → admin credit-request
 * flow (create, admin queue with credits preview, approve with the full
 * money path, reject with lock release).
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

function seedFirestore() {
  mockDb.seed('garages/g1', {
    name: 'Garage One',
    billingModel: 'prepaid_credits',
    createdByDelegateId: DELEGATE_ID,
    credits: 2,
    totalAdminRevenue: 0
  });
  mockDb.seed(`delegates/${DELEGATE_ID}`, {
    name: 'مندوب الشحن',
    phone: '01000000001',
    totalCommissionEarned: 0,
    totalRechargedAmount: 0,
    createdAt: new Date('2026-11-01T10:00:00.000Z')
  });
}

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

/** ids and timestamps differ per backend/run — compare the stable shape. */
function normalizeRequest(r: Record<string, unknown>): Record<string, unknown> {
  const { id, createdAt, reviewedAt, ...rest } = r;
  return rest;
}

async function createRequest(): Promise<string> {
  const res = await (await delegatePost('/api/delegates/credit-requests', { garageId: 'g1', amount: 600 })).json();
  expect(res.success).toBe(true);
  expect(typeof res.id).toBe('string');
  return res.id;
}

describe('Phase 3 PR 7 — dual-backend credit-request write parity', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
  });

  it('creates a request, enforces one-pending-per-garage, and lists identically', async () => {
    seedFirestore();
    const fsId = await createRequest();
    const fsDup = await (await delegatePost('/api/delegates/credit-requests', { garageId: 'g1', amount: 600 })).json();
    expect(fsDup).toEqual({ success: false, error: 'PENDING_REQUEST_EXISTS' });
    const fsDelList = await (await delegateGet('/api/delegates/credit-requests')).json();
    const fsAdminList = await (await adminGet('/api/admin/credit-requests?status=pending')).json();
    expect(fsAdminList.requests[0].creditsPreview).toBe(600);

    const db = createTestD1();
    await seedD1(db);
    d1State.db = db;
    const d1Id = await createRequest();
    const d1Dup = await (await delegatePost('/api/delegates/credit-requests', { garageId: 'g1', amount: 600 })).json();
    expect(d1Dup).toEqual(fsDup);
    const d1DelList = await (await delegateGet('/api/delegates/credit-requests')).json();
    expect(d1DelList.requests.map(normalizeRequest)).toEqual(fsDelList.requests.map(normalizeRequest));
    const d1AdminList = await (await adminGet('/api/admin/credit-requests?status=pending')).json();
    expect(d1AdminList.hasMore).toBe(fsAdminList.hasMore);
    expect(d1AdminList.requests.map(normalizeRequest)).toEqual(fsAdminList.requests.map(normalizeRequest));
    expect(d1AdminList.requests[0].creditsPreview).toBe(fsAdminList.requests[0].creditsPreview);
    expect(typeof fsId).toBe('string');
    expect(typeof d1Id).toBe('string');
  });

  it('approves with the full money path identically (grant, commission, admin summary, lock release)', async () => {
    seedFirestore();
    const fsId = await createRequest();
    const fsApprove = await (await adminPost(`/api/admin/credit-requests/${fsId}/approve`)).json();
    expect(fsApprove.success).toBe(true);
    expect(fsApprove.credits).toBe(602);
    expect(fsApprove.creditsGranted).toBe(600);
    expect(fsApprove.paymentAmountEgp).toBe(600);
    expect(fsApprove.commissionGranted).toBe(true);
    expect(fsApprove.commissionAmount).toBe(100);
    expect(fsApprove.referralAward).toBeNull();
    const fsReApprove = await (await adminPost(`/api/admin/credit-requests/${fsId}/approve`)).json();
    expect(fsReApprove.success).toBe(false);
    const fsGarage = mockDb.records.get('garages/g1');
    expect(fsGarage.credits).toBe(602);
    expect(fsGarage.totalAdminRevenue).toBe(600);
    expect(fsGarage.lastCommissionGrantAt).toBeTruthy();
    const fsDelegate = mockDb.records.get(`delegates/${DELEGATE_ID}`);
    expect(fsDelegate.totalCommissionEarned).toBe(100);
    expect(fsDelegate.totalRechargedAmount).toBe(100);
    const fsSummary = mockDb.records.get('admin_summary/global');
    expect(fsSummary.totalAdminRevenue).toBe(600);
    // Lock release: the garage can request again after approval.
    const fsSecond = await createRequest();

    const db = createTestD1();
    await seedD1(db);
    d1State.db = db;
    const d1Id = await createRequest();
    const d1Approve = await (await adminPost(`/api/admin/credit-requests/${d1Id}/approve`)).json();
    expect(d1Approve).toEqual(fsApprove);
    const d1ReApprove = await (await adminPost(`/api/admin/credit-requests/${d1Id}/approve`)).json();
    expect(d1ReApprove).toEqual(fsReApprove);
    const d1Garage = await getGarageDoc(db, 'g1');
    expect(d1Garage?.credits).toBe(602);
    expect(d1Garage?.totalAdminRevenue).toBe(600);
    expect(d1Garage?.lastCommissionGrantAt).toBeTruthy();
    const d1Delegate = await getDelegate(db, DELEGATE_ID);
    expect(Number(d1Delegate?.totalCommissionEarned)).toBe(100);
    expect(Number(d1Delegate?.totalRechargedAmount)).toBe(100);
    const d1Summary = await getAdminSummary(db, 'global');
    expect(Number(d1Summary?.totalAdminRevenue)).toBe(600);
    const d1Second = await createRequest();
    expect(typeof d1Second).toBe('string');
    expect(fsSecond).toBeTruthy();
  });

  it('rejects identically and releases the lock identically', async () => {
    seedFirestore();
    const fsId = await createRequest();
    const fsReject = await (await adminPost(`/api/admin/credit-requests/${fsId}/reject`)).json();
    expect(fsReject).toEqual({ success: true });
    const fsReReject = await (await adminPost(`/api/admin/credit-requests/${fsId}/reject`)).json();
    expect(fsReReject).toEqual({ success: false, error: 'CREDIT_REQUEST_ALREADY_PROCESSED' });
    const fsList = await (await delegateGet('/api/delegates/credit-requests')).json();
    expect(fsList.requests[0].status).toBe('rejected');
    const fsNewId = await createRequest();
    expect(typeof fsNewId).toBe('string');
    const fsMissing = await (await adminPost('/api/admin/credit-requests/ghost/reject')).json();
    expect(fsMissing).toEqual({ success: false, error: 'CREDIT_REQUEST_NOT_FOUND' });

    const db = createTestD1();
    await seedD1(db);
    d1State.db = db;
    const d1Id = await createRequest();
    const d1Reject = await (await adminPost(`/api/admin/credit-requests/${d1Id}/reject`)).json();
    expect(d1Reject).toEqual(fsReject);
    const d1ReReject = await (await adminPost(`/api/admin/credit-requests/${d1Id}/reject`)).json();
    expect(d1ReReject).toEqual(fsReReject);
    const d1List = await (await delegateGet('/api/delegates/credit-requests')).json();
    expect(d1List.requests[0].status).toBe('rejected');
    const d1NewId = await createRequest();
    expect(typeof d1NewId).toBe('string');
    const d1Missing = await (await adminPost('/api/admin/credit-requests/ghost/reject')).json();
    expect(d1Missing).toEqual(fsMissing);
  });
});
