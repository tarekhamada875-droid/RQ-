import { vi, describe, it, expect, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';
import { MockFirestore, mockAdminAuth, installDefaultWorkerTestSessionHeaders } from './mockFirestore';

const mockDb = new MockFirestore();

vi.mock('../../server/firebaseAdmin', () => ({
  get adminDb() {
    return mockDb;
  },
  adminAuth: mockAdminAuth,
  firebaseConfig: {},
  initializeFirebaseAdmin: () => {},
  isFirebaseAdminInitialized: () => true,
  FieldValue: { increment: (v: number) => ({ __op: 'increment', value: v }) },
}));

import { api } from '../../server/api';
import { getCairoDayBounds } from '../../server/projections';
installDefaultWorkerTestSessionHeaders(api, mockDb);

describe('CF8 — Cloudflare Worker Garage Management & Final Hardening Routes', () => {
  const operatorToken = 'test-operator-token-32-chars-long!!';
  const workerEnv = { BACKEND_OPERATOR_TOKEN: operatorToken };
  const testGarageId = 'worker-test-garage-cf8';

  beforeEach(async () => {
    mockDb.clear();
    mockDb.seed(`garages/${testGarageId}`, {
      name: 'Existing Hardening Garage',
      hourlyRate: 10,
      overnightRate: 50,
      status: 'approved',
      dailyCapacity: 40,
      createdAt: new Date('2026-10-17T10:00:00.000Z')
    });
  });

  const startDeletion = (garageId: string) => api.fetch(new Request('http://localhost/api/garages/delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-admin-token' },
    body: JSON.stringify({ garageId })
  }), workerEnv);

  const stepDeletion = (garageId: string, jobToken: string, token = 'valid-admin-token') => api.fetch(new Request('http://localhost/api/garages/delete-step', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ garageId, jobToken })
  }), workerEnv);

  const completeDeletion = async (garageId: string, jobToken: string) => {
    for (let index = 0; index < 100; index += 1) {
      const response = await stepDeletion(garageId, jobToken);
      const body = await response.json() as any;
      expect(response.status).toBe(200);
      if (body.status === 'completed') return body;
      expect(body.status).toBe('running');
    }
    throw new Error('Synthetic garage deletion did not complete within 100 bounded steps');
  };

  it('serves read-only reconciliation diagnostics for Admin with Cairo-day event boundaries', async () => {
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(new Date());
    // Use the server's DST-aware Cairo midnight (handles the UTC+2/UTC+3 transition)
    const { start: dayStart, end: dayEnd } = getCairoDayBounds(today);
    const eventAt = (minutesAfterStart: number) => new Date(dayStart.getTime() + minutesAfterStart * 60_000).toISOString();
    mockDb.seed(`garages/${testGarageId}`, {
      carsInside: 2, lastTransactionDate: today, todayCount: 1, todayRevenue: 45
    });
    mockDb.seed(`garages/${testGarageId}/daily_stats/${today}`, { count: 1, exitsCount: 1, revenue: 45 });
    mockDb.seed(`garages/${testGarageId}/vehicles/inside-1`, { status: 'inside' });
    mockDb.seed(`garages/${testGarageId}/vehicles/inside-2`, { status: 'inside' });
    mockDb.seed(`garages/${testGarageId}/vehicles/outside`, { status: 'outside' });
    mockDb.seed(`garages/${testGarageId}/events/enter`, { occurredAt: eventAt(1), eventType: 'vehicle_entered' });
    mockDb.seed(`garages/${testGarageId}/events/exit`, { occurredAt: eventAt(2), eventType: 'vehicle_exited', payload: { cost: 50 } });
    mockDb.seed(`garages/${testGarageId}/events/refund`, { occurredAt: eventAt(3), eventType: 'vehicle_refunded', payload: { refundAmount: 5 } });
    mockDb.seed(`garages/${testGarageId}/events/before-day`, { occurredAt: new Date(dayStart.getTime() - 1).toISOString(), eventType: 'vehicle_entered' });
    mockDb.seed(`garages/${testGarageId}/events/next-day`, { occurredAt: new Date(dayEnd.getTime() + 60_000).toISOString(), eventType: 'vehicle_entered' });
    const recordsBefore = new Map([...mockDb.records.entries()].map(([path, data]) => [path, structuredClone(data)]));

    const response = await api.fetch(new Request('http://localhost/api/garages/reconciliation', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({ garageId: testGarageId })
    }), workerEnv);
    const body = await response.json() as any;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      success: true,
      data: {
        garageId: testGarageId,
        date: today,
        expected: { carsInside: 2, todayCount: 1, todayRevenue: 45 },
        actual: { carsInside: 2, todayCount: 1, todayRevenue: 45 },
        eventLedgerSummary: {
          totalRecordedEvents: 3, todayEnters: 1, todayExits: 1, todayRefunds: 1,
          eventGrossRevenue: 50, eventRefundRevenue: 5, eventDerivedRevenue: 45
        },
        operationalStateConsistent: true,
        dailyStatsConsistent: true,
        eventLedgerConsistent: true,
        overallConsistent: true,
        isConsistent: true
      }
    });
    expect([...mockDb.records.entries()]).toEqual([...recordsBefore.entries()]);
  });

  it('requires an authenticated Admin for reconciliation and rejects backend-operator mutations', async () => {
    const unauthenticated = await api.fetch(new Request('http://localhost/api/garages/reconciliation', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ garageId: testGarageId })
    }), workerEnv);
    expect(unauthenticated.status).toBe(401);

    for (const token of ['valid-garage-token-garage-a', 'valid-delegate-token', 'valid-worker-token']) {
      const response = await api.fetch(new Request('http://localhost/api/garages/reconciliation', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ garageId: testGarageId })
      }), workerEnv);
      if (token === 'valid-worker-token') {
        expect(response.status).toBe(401);
        expect(await response.json()).toMatchObject({ success: false, error: 'SESSION_REVOKED', code: 'SESSION_REVOKED', statusCode: 401 });
      } else {
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ success: false, error: 'FORBIDDEN: Admin role required', code: 'FORBIDDEN', statusCode: 403 });
      }
    }

    const operator = await api.fetch(new Request('http://localhost/api/garages/reconciliation', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Backend-Operator-Token': operatorToken },
      body: JSON.stringify({ garageId: testGarageId })
    }), workerEnv);
    expect(operator.status).toBe(403);
    expect(await operator.json()).toMatchObject({ success: false, error: expect.stringContaining('Mutating operations') });
  });

  it('matches validation and missing-garage error contracts without writes', async () => {
    const invalid = await api.fetch(new Request('http://localhost/api/garages/reconciliation', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({ garageId: 'invalid/id' })
    }), workerEnv);
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ success: false, error: 'Invalid characters in garageId' });

    const missing = await api.fetch(new Request('http://localhost/api/garages/reconciliation', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({ garageId: 'missing-reconciliation-garage' })
    }), workerEnv);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ success: false, error: 'GARAGE_NOT_FOUND' });
  });

  it('1. POST /api/garages/create creates new garage record and pin', async () => {
    // Unauthenticated
    const unauthRes = await api.fetch(new Request('http://localhost/api/garages/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'New Test Garage', pin: '9876' })
    }));
    expect(unauthRes.status).toBe(401);

    const testPin = String(Math.floor(10000 + Math.random() * 90000));
    const createRes = await api.fetch(new Request('http://localhost/api/garages/create', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer valid-admin-token'
      },
      body: JSON.stringify({
        name: 'New Test Garage',
        phone: '01099990000',
        pin: testPin,
        isTrial: true
      })
    }), workerEnv);

    expect(createRes.status).toBe(200);
    const body = await createRes.json() as any;
    expect(body.success).toBe(true);
    expect(body.id).toBeDefined();
  });

  it('1b. POST /api/garages/create stores the canonical phone form (audit N9 parity)', async () => {
    const testPin = String(Math.floor(10000 + Math.random() * 90000));
    const createRes = await api.fetch(new Request('http://localhost/api/garages/create', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer valid-admin-token'
      },
      body: JSON.stringify({
        name: 'Phone Normalization Garage',
        phone: ' 010-1234 5678 ',
        pin: testPin,
        isTrial: true
      })
    }), workerEnv);

    expect(createRes.status).toBe(200);
    const body = await createRes.json() as any;
    const stored = mockDb.records.get(`garages/${body.id}`);
    expect(stored).toMatchObject({ phone: '01012345678' });
  });

  it('prevents delegates from self-assigning trial credits during garage creation', async () => {
    const recordsBefore = new Map([...mockDb.records.entries()].map(([path, data]) => [path, structuredClone(data)]));
    const response = await api.fetch(new Request('http://localhost/api/garages/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-delegate-token' },
      body: JSON.stringify({ name: 'Delegate Trial Garage', pin: '81726354', isTrial: true })
    }), workerEnv);

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ success: false, code: 'FORBIDDEN', error: 'FORBIDDEN: Trial credits require Admin approval', statusCode: 403 });
    const businessRecords = (records: Map<string, any>) => [...records.entries()].filter(([path]) =>
      !path.startsWith('rate_limits/') && !path.startsWith('rate_limits_')
    );
    expect(businessRecords(mockDb.records)).toEqual(businessRecords(recordsBefore));
    expect([...mockDb.records.keys()].some((path) => path.startsWith('credit_ledger/'))).toBe(false);
  });

  it('rejects legacy garage creation fields before any write', async () => {
    const recordsBefore = new Map([...mockDb.records.entries()].map(([path, data]) => [path, structuredClone(data)]));
    const writesBefore = mockDb.documentWriteCount;
    const response = await api.fetch(new Request('http://localhost/api/garages/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({ name: 'Legacy Field Garage', pin: '12345', billingModel: 'subscription' })
    }), workerEnv);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ success: false, error: 'RETIRED_GARAGE_FIELD', field: 'billingModel' });
    expect(mockDb.documentWriteCount).toBeGreaterThanOrEqual(writesBefore);
    const businessRecords = (records: Map<string, any>) => [...records.entries()].filter(([path]) => !path.startsWith('rate_limits/'));
    expect(businessRecords(mockDb.records)).toEqual(businessRecords(recordsBefore));
    expect([...mockDb.records.keys()].some((path) => path.startsWith('garages/') && path !== `garages/${testGarageId}`)).toBe(false);
  });

  it('2. POST /api/garages/update updates garage configuration fields', async () => {
    const updateRes = await api.fetch(new Request('http://localhost/api/garages/update', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer valid-admin-token'
      },
      body: JSON.stringify({
        id: testGarageId,
        hourlyRate: 15,
        overnightRate: 60,
        ownerName: 'Hardened Owner'
      })
    }), workerEnv);

    expect(updateRes.status).toBe(200);
    const body = await updateRes.json() as any;
    expect(body.success).toBe(true);
  });

  it('2b. POST /api/garages/update stores the canonical phone form (audit N9 parity)', async () => {
    const updateRes = await api.fetch(new Request('http://localhost/api/garages/update', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer valid-admin-token'
      },
      body: JSON.stringify({
        id: testGarageId,
        phone: ' +20(100)123-4567 '
      })
    }), workerEnv);

    expect(updateRes.status).toBe(200);
    expect(mockDb.records.get(`garages/${testGarageId}`)).toMatchObject({ phone: '+201001234567' });

    const arabicRes = await api.fetch(new Request('http://localhost/api/garages/update', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer valid-admin-token'
      },
      body: JSON.stringify({
        id: testGarageId,
        phone: '٠١٠١٢٣٤٥٦٧٨'
      })
    }), workerEnv);

    expect(arabicRes.status).toBe(200);
    expect(mockDb.records.get(`garages/${testGarageId}`)).toMatchObject({ phone: '01012345678' });
  });

  it('3. POST /api/garages/delete starts a resumable job; bounded steps remove only owned data and complete it', async () => {
    for (let index = 0; index < 401; index += 1) {
      mockDb.seed(`garages/${testGarageId}/vehicles/vehicle-${index}`, { plateNumber: `TEST${index}` });
    }
    mockDb.seed(`garages/${testGarageId}/subscribers/subscriber-1`, { plateNumber: 'TEST-SUBSCRIBER' });
    mockDb.seed(`activity_logs/old-garage-log`, { garageId: testGarageId, actionType: 'old' });
    mockDb.seed(`recharge_requests/garage-request`, { garageId: testGarageId });
    mockDb.seed(`garage_sessions/garage-session`, { entityId: testGarageId });
    mockDb.seed(`private_pins/garage-pin`, { entityId: testGarageId, entityType: 'garages' });
    mockDb.seed(`pin_reservations/garage-pin-reservation`, { entityId: testGarageId, entityType: 'garages' });
    mockDb.seed(`private_pins/unrelated-pin`, { entityId: testGarageId, entityType: 'supervisors' });

    const deleteRes = await startDeletion(testGarageId);
    expect(deleteRes.status).toBe(202);
    const body = await deleteRes.json() as any;
    expect(body).toMatchObject({ success: true, garageId: testGarageId, status: 'running', phase: 'preparing', processedRecords: 0 });
    expect(body.jobToken).toMatch(/^[0-9a-f-]{36}$/i);
    expect(mockDb.records.has(`garages/${testGarageId}/vehicles/vehicle-0`)).toBe(true);
    expect(mockDb.records.get(`garage_deletion_jobs/${testGarageId}`)?.executionMode).toBe('client_steps');

    const firstStepResponse = await stepDeletion(testGarageId, body.jobToken);
    expect(firstStepResponse.status).toBe(200);
    expect(await firstStepResponse.json()).toMatchObject({
      success: true, status: 'running', phase: 'deleting', processedRecords: 200, deletedThisStep: 200
    });
    const completed = await completeDeletion(testGarageId, body.jobToken);
    expect(completed).toMatchObject({ success: true, status: 'completed', phase: 'complete' });

    expect(mockDb.records.has(`garages/${testGarageId}`)).toBe(false);
    expect([...mockDb.records.keys()].some((path) => path.startsWith(`garages/${testGarageId}/vehicles/`))).toBe(false);
    expect(mockDb.records.has(`garages/${testGarageId}/subscribers/subscriber-1`)).toBe(false);
    expect(mockDb.records.has('recharge_requests/garage-request')).toBe(false);
    expect(mockDb.records.has('garage_sessions/garage-session')).toBe(false);
    expect(mockDb.records.has('private_pins/garage-pin')).toBe(false);
    expect(mockDb.records.has('pin_reservations/garage-pin-reservation')).toBe(false);
    expect(mockDb.records.has('private_pins/unrelated-pin')).toBe(true);
    expect(mockDb.records.get(`garage_deletion_jobs/${testGarageId}`)?.status).toBe('completed');
    const deletionLogs = [...mockDb.records.entries()].filter(([path, data]) => path.startsWith('activity_logs/') && data.garageId === testGarageId);
    expect(deletionLogs).toHaveLength(1);
    expect(deletionLogs[0][1].actionType).toBe('garage_delete');
  });

  it('does not let unrelated financial requests consume the garage-deletion limit', async () => {
    const now = Date.now();
    const financialPath = `rate_limits/${createHash('sha256').update('fin:admin-uid').digest('hex')}`;
    const deletionPath = `rate_limits/${createHash('sha256').update('garage-delete:admin-uid').digest('hex')}`;
    mockDb.seed(financialPath, { count: 30, resetAt: now + 60_000, expiresAt: new Date(now + 60_000) });

    const response = await startDeletion(testGarageId);

    expect(response.status).toBe(202);
    expect(mockDb.records.get(financialPath)).toMatchObject({ count: 30 });
    expect(mockDb.records.get(deletionPath)).toMatchObject({ count: 1 });
  });

  it('limits new deletion starts and makes a throttled response write no garage or job data', async () => {
    const ids = ['delete-limit-a', 'delete-limit-b', 'delete-limit-c', 'delete-limit-d'];
    ids.forEach((id) => mockDb.seed(`garages/${id}`, { name: id }));

    for (const id of ids.slice(0, 3)) {
      expect((await startDeletion(id)).status).toBe(202);
    }
    const blocked = await startDeletion(ids[3]);
    const body = await blocked.json() as any;
    const rateLimitPath = `rate_limits/${createHash('sha256').update('garage-delete:admin-uid').digest('hex')}`;

    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('Retry-After')).toMatch(/^\d+$/);
    expect(body).toMatchObject({ success: false, code: 'RATE_LIMIT_EXCEEDED', statusCode: 429 });
    expect(body.retryAfterSeconds).toBeGreaterThan(0);
    expect(mockDb.records.has(`garage_deletion_jobs/${ids[3]}`)).toBe(false);
    expect(mockDb.records.get(`garages/${ids[3]}`)).not.toHaveProperty('isDeleting');
    expect(mockDb.records.get(rateLimitPath)).toMatchObject({ count: 3 });
  });

  it('returns a running job and reports actual deletion counts through the Admin-only status route', async () => {
    for (let index = 0; index < 3; index += 1) {
      mockDb.seed(`garages/${testGarageId}/vehicles/progress-${index}`, { plateNumber: `PROGRESS${index}` });
    }
    const start = await startDeletion(testGarageId);
    expect(start.status).toBe(202);
    const startBody = await start.json() as any;
    expect(startBody).toMatchObject({ success: true, garageId: testGarageId, status: 'running', processedRecords: 0 });
    expect(mockDb.records.get(`garage_deletion_jobs/${testGarageId}`)?.status).toBe('running');

    const firstStep = await stepDeletion(testGarageId, startBody.jobToken);
    expect(await firstStep.json()).toMatchObject({ status: 'running', phase: 'deleting', processedRecords: 3 });
    const status = await api.fetch(new Request(`http://localhost/api/garages/delete-status?garageId=${testGarageId}`, {
      headers: { Authorization: 'Bearer valid-admin-token' }
    }), workerEnv);
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ success: true, garageId: testGarageId, status: 'running', phase: 'deleting', processedRecords: 3 });

    await completeDeletion(testGarageId, startBody.jobToken);
    const completedStatus = await api.fetch(new Request(`http://localhost/api/garages/delete-status?garageId=${testGarageId}`, {
      headers: { Authorization: 'Bearer valid-admin-token' }
    }), workerEnv);
    expect(await completedStatus.json()).toMatchObject({
      success: true, garageId: testGarageId, status: 'completed', phase: 'complete', processedRecords: 3, retryable: false
    });

    const deniedStatus = await api.fetch(new Request(`http://localhost/api/garages/delete-status?garageId=${testGarageId}`, {
      headers: { Authorization: 'Bearer valid-garage-token-garage-a' }
    }), workerEnv);
    expect(deniedStatus.status).toBe(403);
    const deniedStep = await stepDeletion(testGarageId, startBody.jobToken, 'valid-garage-token-garage-a');
    expect(deniedStep.status).toBe(403);
  });

  it('resumes a client-step job with its token and does not overlap a still-active legacy background job', async () => {
    const firstStart = await startDeletion(testGarageId);
    const firstBody = await firstStart.json() as any;
    const resumedStart = await startDeletion(testGarageId);
    const resumedBody = await resumedStart.json() as any;
    expect(firstStart.status).toBe(202);
    expect(resumedStart.status).toBe(202);
    expect(resumedBody.jobToken).toBe(firstBody.jobToken);
    await completeDeletion(testGarageId, resumedBody.jobToken);

    const legacyGarageId = 'legacy-active-delete-test';
    mockDb.seed(`garages/${legacyGarageId}`, { name: 'Legacy active garage', isDeleting: true });
    mockDb.seed(`garage_deletion_jobs/${legacyGarageId}`, {
      garageId: legacyGarageId,
      garageName: 'Legacy active garage',
      status: 'running',
      phase: 'deleting',
      leaseToken: '11111111-1111-4111-8111-111111111111',
      leaseExpiresAt: new Date(Date.now() + 60_000),
      processedRecords: 0
    });
    const legacyStart = await startDeletion(legacyGarageId);
    expect(legacyStart.status).toBe(409);
    expect(await legacyStart.json()).toMatchObject({ code: 'GARAGE_DELETION_STILL_RUNNING', statusCode: 409 });
    expect(mockDb.records.get(`garage_deletion_jobs/${legacyGarageId}`)?.leaseToken).toBe('11111111-1111-4111-8111-111111111111');
  });

  it('returns machine-readable codes for missing deletion targets and denied status reads', async () => {
    const missingStart = await api.fetch(new Request('http://localhost/api/garages/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({ garageId: 'missing-garage' })
    }), workerEnv);
    expect(missingStart.status).toBe(404);
    expect(await missingStart.json()).toMatchObject({ success: false, code: 'GARAGE_NOT_FOUND', statusCode: 404 });

    const invalidGarageId = await stepDeletion('invalid garage id', 'not-a-job-token');
    expect(invalidGarageId.status).toBe(400);
    expect(mockDb.records.has('garage_deletion_jobs/')).toBe(false);
    const invalidJobToken = await stepDeletion(testGarageId, 'not-a-job-token');
    expect(invalidJobToken.status).toBe(400);
    expect(await invalidJobToken.json()).toMatchObject({ code: 'INVALID_DELETION_JOB_TOKEN', statusCode: 400 });
    expect(mockDb.records.has(`garage_deletion_jobs/${testGarageId}`)).toBe(false);

    const missingStatus = await api.fetch(new Request(`http://localhost/api/garages/delete-status?garageId=missing-garage`, {
      headers: { Authorization: 'Bearer valid-admin-token' }
    }), workerEnv);
    expect(missingStatus.status).toBe(404);
    expect(await missingStatus.json()).toMatchObject({ success: false, code: 'DELETION_JOB_NOT_FOUND', statusCode: 404 });

    const deniedStatus = await api.fetch(new Request('http://localhost/api/garages/delete-status?garageId=any-garage', {
      headers: { Authorization: 'Bearer valid-garage-token-garage-a' }
    }), workerEnv);
    expect(deniedStatus.status).toBe(403);
    expect(await deniedStatus.json()).toMatchObject({ success: false, code: 'FORBIDDEN', statusCode: 403 });
  });

  it('records a safe failure after a partial batch and resumes without deleting unrelated records', async () => {
    for (let index = 0; index < 401; index += 1) {
      mockDb.seed(`garages/${testGarageId}/vehicles/retry-${index}`, { plateNumber: `RETRY${index}` });
    }
    mockDb.seed('garages/other-garage', { name: 'Must remain' });
    const start = await startDeletion(testGarageId);
    const startBody = await start.json() as any;
    expect(start.status).toBe(202);
    const firstStep = await stepDeletion(testGarageId, startBody.jobToken);
    expect(await firstStep.json()).toMatchObject({ status: 'running', processedRecords: 200 });

    const originalTransaction = mockDb.runTransaction.bind(mockDb);
    let failNextTransaction = true;
    mockDb.runTransaction = (async (callback: (transaction: any) => Promise<any>) => {
      if (failNextTransaction) {
        failNextTransaction = false;
        throw new Error('FIRESTORE_QUERY_FAILED:503');
      }
      return originalTransaction(callback);
    }) as any;

    const failed = await stepDeletion(testGarageId, startBody.jobToken);
    expect(failed.status).toBe(500);
    expect(await failed.json()).toMatchObject({ code: 'GARAGE_DELETION_QUERY_FAILED', statusCode: 500 });
    mockDb.runTransaction = originalTransaction as any;
    expect(mockDb.records.get(`garage_deletion_jobs/${testGarageId}`)).toMatchObject({
      status: 'failed', phase: 'failed', errorCode: 'GARAGE_DELETION_QUERY_FAILED', processedRecords: 200
    });
    expect(mockDb.records.has(`garages/${testGarageId}`)).toBe(true);
    expect(mockDb.records.has(`garages/${testGarageId}/vehicles/retry-0`)).toBe(false);
    expect(mockDb.records.has(`garages/${testGarageId}/vehicles/retry-400`)).toBe(true);
    expect(mockDb.records.has('garages/other-garage')).toBe(true);

    const retried = await startDeletion(testGarageId);
    expect(retried.status).toBe(202);
    const retryBody = await retried.json() as any;
    expect(retryBody.processedRecords).toBe(200);
    const completed = await completeDeletion(testGarageId, retryBody.jobToken);
    expect(completed).toMatchObject({ success: true, status: 'completed', processedRecords: 401 });
    expect(mockDb.records.has(`garages/${testGarageId}`)).toBe(false);
    expect(mockDb.records.has('garages/other-garage')).toBe(true);
    expect([...mockDb.records.entries()].filter(([path, data]) => path.startsWith('activity_logs/') && data.garageId === testGarageId)).toHaveLength(1);
  });

  it('4. POST /api/garages/delete resumes a running job after the garage root was removed', async () => {
    mockDb.records.delete(`garages/${testGarageId}`);
    mockDb.seed(`garage_deletion_jobs/${testGarageId}`, {
      garageId: testGarageId,
      garageName: 'Synthetic Resume Garage',
      status: 'running'
    });
    mockDb.seed(`garages/${testGarageId}/events/leftover-event`, { type: 'synthetic' });

    const deleteRes = await startDeletion(testGarageId);
    expect(deleteRes.status).toBe(202);
    const startBody = await deleteRes.json() as any;
    expect(startBody).toMatchObject({ success: true, status: 'running' });
    await completeDeletion(testGarageId, startBody.jobToken);
    expect(mockDb.records.has(`garages/${testGarageId}/events/leftover-event`)).toBe(false);
    expect(mockDb.records.get(`garage_deletion_jobs/${testGarageId}`)?.status).toBe('completed');
  });

  it('5. GET /api/garages and GET /api/garages/:id return live garage data', async () => {
    const listRes = await api.fetch(new Request('http://localhost/api/garages', {
      headers: { 'Authorization': 'Bearer valid-admin-token' }
    }), workerEnv);

    expect(listRes.status).toBe(200);
    const listBody = await listRes.json() as any;
    expect(listBody.success).toBe(true);
    expect(Array.isArray(listBody.garages)).toBe(true);

    const getRes = await api.fetch(new Request(`http://localhost/api/garages/${testGarageId}`, {
      headers: { 'Authorization': 'Bearer valid-admin-token' }
    }), workerEnv);

    expect(getRes.status).toBe(200);
    const getBody = await getRes.json() as any;
    expect(getBody.success).toBe(true);
    expect(getBody.garage.id).toBe(testGarageId);
  });

  it('ISSUE 3 (2026-11-19): GET /api/garages overrides stale doc-stored carsInside with the maintained-summary value', async () => {
    // Owner debug file showed carsInside=0 on the admin list for a garage
    // that actually had 67 vehicles inside. The garage doc's carsInside
    // field drifts when check-in/out transactions are interrupted; the
    // maintained_summary/current doc is updated transactionally via
    // FieldValue.increment so it's always accurate. The list endpoint
    // must prefer the maintained summary over the doc-stored value.
    mockDb.seed('garages/cars-inside-fix', {
      name: 'Garage With Stale carsInside',
      hourlyRate: 25,
      overnightRate: 50,
      status: 'approved',
      // Doc-stored value is 0 — the stale, drifted value
      carsInside: 0,
      createdAt: new Date('2026-10-18T13:42:05.750Z')
    });
    // Maintained summary has the authoritative value: 67 inside
    mockDb.seed('garages/cars-inside-fix/maintained_summary/current', {
      schemaVersion: 1,
      carsInside: 67,
      updatedAt: new Date()
    });

    const listRes = await api.fetch(new Request('http://localhost/api/garages?limit=50', {
      headers: { Authorization: 'Bearer valid-admin-token' }
    }), workerEnv);

    expect(listRes.status).toBe(200);
    const listBody = await listRes.json() as any;
    expect(listBody.success).toBe(true);
    const garage = listBody.garages.find((g: any) => g.id === 'cars-inside-fix');
    expect(garage).toBeDefined();
    // The list endpoint must have overridden the stale 0 with the maintained 67
    expect(garage.carsInside).toBe(67);
  });

  it('PR D (wiring audit): GET /api/garages floors a negative maintained carsInside at zero', async () => {
    // The maintained copy is updated with atomic FieldValue.increment
    // deltas, so a drifted doc can be driven below zero (e.g. a check-out
    // landing on a summary that was already reset to 0). A negative car
    // count is never meaningful — the admin list must never display one.
    mockDb.seed('garages/negative-cars-fix', {
      name: 'Garage With Negative carsInside',
      hourlyRate: 25,
      overnightRate: 50,
      status: 'approved',
      carsInside: 2,
      createdAt: new Date('2026-11-30T08:00:00.000Z')
    });
    mockDb.seed('garages/negative-cars-fix/maintained_summary/current', {
      schemaVersion: 1,
      carsInside: -1,
      updatedAt: new Date()
    });

    const listRes = await api.fetch(new Request('http://localhost/api/garages?limit=50', {
      headers: { Authorization: 'Bearer valid-admin-token' }
    }), workerEnv);

    expect(listRes.status).toBe(200);
    const listBody = await listRes.json() as any;
    expect(listBody.success).toBe(true);
    const garage = listBody.garages.find((g: any) => g.id === 'negative-cars-fix');
    expect(garage).toBeDefined();
    expect(garage.carsInside).toBe(0);
  });

  it('ISSUE 3 (2026-11-19): GET /api/garages falls back to doc-stored carsInside when no maintained summary exists', async () => {
    // A brand-new garage that has never had a check-in or dashboard-summary
    // rebuild has no maintained_summary doc. The list endpoint must not
    // blank out carsInside in that case — it should fall back to whatever
    // the garage doc says (which may legitimately be 0 for a new garage).
    mockDb.seed('garages/brand-new-garage', {
      name: 'Brand New Garage',
      hourlyRate: 10,
      overnightRate: 100,
      status: 'approved',
      carsInside: 0,
      createdAt: new Date('2026-11-19T10:00:00.000Z')
    });
    // No maintained_summary/current doc seeded

    const listRes = await api.fetch(new Request('http://localhost/api/garages?limit=50', {
      headers: { Authorization: 'Bearer valid-admin-token' }
    }), workerEnv);

    expect(listRes.status).toBe(200);
    const listBody = await listRes.json() as any;
    const garage = listBody.garages.find((g: any) => g.id === 'brand-new-garage');
    expect(garage).toBeDefined();
    // No maintained summary → fall back to doc-stored value
    expect(garage.carsInside).toBe(0);
  });

  it('ISSUE 3 (2026-11-19): GET /api/garages ignores stale maintained summary (wrong schemaVersion) and falls back', async () => {
    // If the maintained summary is from an old schema version or marked
    // stale, the list endpoint must NOT use its carsInside — it should
    // fall back to the doc-stored value. This protects against a
    // maintained-summary rollback bringing the admin list down with it.
    mockDb.seed('garages/stale-summary-garage', {
      name: 'Garage With Stale Summary',
      carsInside: 42,
      status: 'approved',
      createdAt: new Date('2026-10-01T00:00:00.000Z')
    });
    mockDb.seed('garages/stale-summary-garage/maintained_summary/current', {
      schemaVersion: 0,  // Wrong version → isUsableMaintainedSummary returns false
      carsInside: 999,   // Would be wrong if used
      updatedAt: new Date()
    });

    const listRes = await api.fetch(new Request('http://localhost/api/garages?limit=50', {
      headers: { Authorization: 'Bearer valid-admin-token' }
    }), workerEnv);

    expect(listRes.status).toBe(200);
    const listBody = await listRes.json() as any;
    const garage = listBody.garages.find((g: any) => g.id === 'stale-summary-garage');
    expect(garage).toBeDefined();
    // Stale/wrong-schema summary → fall back to doc-stored value
    expect(garage.carsInside).toBe(42);
  });

  it('pages the garage list with a stable tie-break and a bounded sentinel read', async () => {
    for (let index = 0; index < 6; index += 1) {
      mockDb.seed(`garages/page-${index}`, { name: `Garage ${index}`, createdAt: new Date('2026-10-17T10:00:00.000Z') });
    }
    mockDb.resetDocumentCounts();
    const fetchPage = (cursor?: string) => {
      const params = new URLSearchParams({ limit: '2' });
      if (cursor) params.set('cursor', cursor);
      return api.fetch(new Request(`http://localhost/api/garages?${params}`, {
        headers: { Authorization: 'Bearer valid-admin-token' }
      }), workerEnv);
    };
    const firstResponse = await fetchPage();
    const first = await firstResponse.json() as any;
    expect(firstResponse.status).toBe(200);
    expect(first.garages).toHaveLength(2);
    // Perf audit F1: the duplicated `items` alias is no longer sent (50% payload cut).
    expect(first.items).toBeUndefined();
    expect(first.hasMore).toBe(true);
    expect(mockDb.queryResultSizes.at(-1)).toBe(3);

    const secondResponse = await fetchPage(first.nextCursor);
    const second = await secondResponse.json() as any;
    const thirdResponse = await fetchPage(second.nextCursor);
    const third = await thirdResponse.json() as any;
    const fourthResponse = await fetchPage(third.nextCursor);
    const fourth = await fourthResponse.json() as any;
    const ids = [...first.garages, ...second.garages, ...third.garages, ...fourth.garages].map((garage: any) => garage.id);
    expect(new Set(ids).size).toBe(7);
    expect(ids).toEqual([...ids].sort((left, right) => right.localeCompare(left)));
    expect(fourth.hasMore).toBe(false);
    expect(fourth.nextCursor).toBeNull();
    expect(mockDb.queryResultSizes.slice(-4)).toEqual([3, 3, 3, 1]);
  });

  it('includes legacy garage records that do not have createdAt', async () => {
    mockDb.seed('garages/legacy-without-created-at-a', { name: 'Legacy Garage A', status: 'approved' });
    mockDb.seed('garages/legacy-without-created-at-b', { name: 'Legacy Garage B', status: 'approved' });

    const response = await api.fetch(new Request('http://localhost/api/garages?limit=10', {
      headers: { Authorization: 'Bearer valid-admin-token' }
    }), workerEnv);
    const body = await response.json() as any;

    expect(response.status).toBe(200);
    expect(body.garages.map((garage: any) => garage.id)).toEqual([
      'worker-test-garage-cf8',
      'legacy-without-created-at-b',
      'legacy-without-created-at-a'
    ]);
    expect(body.hasMore).toBe(false);
    expect(body.nextCursor).toBeNull();
  });
});
