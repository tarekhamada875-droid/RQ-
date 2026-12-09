import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { MockFirestore, mockAdminAuth, installDefaultWorkerTestSessionHeaders } from '../../server/workerTestFirestore';
import { type D1BackendTestState } from '../../server/workerTestD1';
import { createTestD1, type TestD1 } from '../../server/db/testD1';
import { insertGarage } from '../../server/db/repos/garages';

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
const d1State: D1BackendTestState = { db: null };
installDefaultWorkerTestSessionHeaders(api as any, mockDb, d1State);

describe('CF8 — Cloudflare Worker Garage Management & Final Hardening Routes', () => {
  const operatorToken = 'test-operator-token-32-chars-long!!';
  const baseEnv = { BACKEND_OPERATOR_TOKEN: operatorToken };
  // Deletion routes read env.DB directly; the conditional garage list/detail
  // routes must keep their Firestore door, so DATA_BACKEND is NOT set here.
  const envWithD1 = () => ({ ...baseEnv, DB: d1State.db });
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
    // Batch 11: the auth middleware is D1-only, so D1 is armed for every test;
    // the create/update routes then take their D1 doors.
    d1State.db = createTestD1();
    await insertGarage(d1State.db, {
      id: testGarageId, name: 'Existing Hardening Garage', hourlyRate: 10,
      overnightRate: 50, status: 'approved', dailyCapacity: 40
    });
  });

  afterEach(() => {
    d1State.db = null;
  });

  /** Firebase erasure PR 2 batch 8: the deletion routes are D1-only — arm a fresh D1 per test. */
  const armD1 = (): TestD1 => {
    const db = createTestD1();
    d1State.db = db;
    return db;
  };

  const startDeletion = (garageId: string) => api.fetch(new Request('http://localhost/api/garages/delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-admin-token' },
    body: JSON.stringify({ garageId })
  }), envWithD1());

  const stepDeletion = (garageId: string, jobToken: string, token = 'valid-admin-token') => api.fetch(new Request('http://localhost/api/garages/delete-step', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ garageId, jobToken })
  }), envWithD1());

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

  const countRows = async (db: TestD1, sql: string, ...bind: unknown[]) =>
    ((await db.prepare(sql).bind(...bind).all()).results || []).length;

  async function seedDeletionGarage(db: TestD1, garageId: string, vehicleCount = 0) {
    await insertGarage(db, { id: garageId, name: 'Existing Hardening Garage', billingModel: 'prepaid_credits' });
    for (let index = 0; index < vehicleCount; index += 1) {
      await db.prepare('INSERT INTO vehicles (garageId, id, plateNumber) VALUES (?, ?, ?)')
        .bind(garageId, `vehicle-${index}`, `TEST${index}`).run();
    }
    await db.prepare('INSERT INTO subscribers (garageId, id, plateNumber) VALUES (?, ?, ?)')
      .bind(garageId, 'subscriber-1', 'TEST-SUBSCRIBER').run();
    await db.prepare('INSERT INTO activity_logs (id, garageId, actionType, timestamp) VALUES (?, ?, ?, ?)')
      .bind('old-garage-log', garageId, 'old', 1700000000000).run();
    await db.prepare('INSERT INTO recharge_requests (id, garageId) VALUES (?, ?)')
      .bind('garage-request', garageId).run();
    const now = Date.now();
    await db.prepare(
      'INSERT INTO sessions (role, uid, sessionId, entityId, isActive, lastActive, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind('garage', `garage-uid-${garageId}`, 'garage-session', garageId, 1, now, now, now).run();
    await db.prepare('INSERT INTO private_pins (id, pinLookupHash, entityType, entityId) VALUES (?, ?, ?, ?)')
      .bind('garage-pin', `hash-${garageId}`, 'garages', garageId).run();
    await db.prepare('INSERT INTO private_pins (id, pinLookupHash, entityType, entityId) VALUES (?, ?, ?, ?)')
      .bind('unrelated-pin', `hash-other-${garageId}`, 'delegates', garageId).run();
    await db.prepare('INSERT INTO pin_reservations (id, lookupHash, entityType, entityId) VALUES (?, ?, ?, ?)')
      .bind('garage-pin-reservation', `hash-res-${garageId}`, 'garages', garageId).run();
  }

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
    }), envWithD1());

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
    }), { ...envWithD1(), DATA_BACKEND: 'd1' });

    expect(createRes.status).toBe(200);
    const body = await createRes.json() as any;
    const stored = await d1State.db!.prepare('SELECT phone FROM garages WHERE id = ?').bind(body.id).first() as any;
    expect(stored).toMatchObject({ phone: '01012345678' });
  });

  it('prevents delegates from self-assigning trial credits during garage creation', async () => {
    const recordsBefore = new Map([...mockDb.records.entries()].map(([path, data]) => [path, structuredClone(data)]));
    const response = await api.fetch(new Request('http://localhost/api/garages/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-delegate-token' },
      body: JSON.stringify({ name: 'Delegate Trial Garage', pin: '81726354', isTrial: true })
    }), envWithD1());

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
    }), envWithD1());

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
    }), envWithD1());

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
    }), { ...envWithD1(), DATA_BACKEND: 'd1' });

    expect(updateRes.status).toBe(200);
    expect(await d1State.db!.prepare('SELECT phone FROM garages WHERE id = ?').bind(testGarageId).first())
      .toMatchObject({ phone: '+201001234567' });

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
    }), { ...envWithD1(), DATA_BACKEND: 'd1' });

    expect(arabicRes.status).toBe(200);
    expect(await d1State.db!.prepare('SELECT phone FROM garages WHERE id = ?').bind(testGarageId).first())
      .toMatchObject({ phone: '01012345678' });
  });

  it('3. POST /api/garages/delete starts a resumable job; bounded steps remove only owned data and complete it', async () => {
    const db = armD1();
    await seedDeletionGarage(db, testGarageId, 401);

    const deleteRes = await startDeletion(testGarageId);
    expect(deleteRes.status).toBe(202);
    const body = await deleteRes.json() as any;
    expect(body).toMatchObject({ success: true, garageId: testGarageId, status: 'running', phase: 'preparing', processedRecords: 0 });
    expect(body.jobToken).toMatch(/^[0-9a-f-]{36}$/i);
    expect(await countRows(db, 'SELECT id FROM vehicles WHERE garageId = ?', testGarageId)).toBe(401);
    const jobRow = (await db.prepare('SELECT * FROM garage_deletion_jobs WHERE id = ?').bind(testGarageId).first()) as any;
    expect(jobRow.executionMode).toBe('client_steps');

    const firstStepResponse = await stepDeletion(testGarageId, body.jobToken);
    expect(firstStepResponse.status).toBe(200);
    expect(await firstStepResponse.json()).toMatchObject({
      success: true, status: 'running', phase: 'deleting', processedRecords: 200, deletedThisStep: 200
    });
    const completed = await completeDeletion(testGarageId, body.jobToken);
    expect(completed).toMatchObject({ success: true, status: 'completed', phase: 'complete' });

    expect(await countRows(db, 'SELECT id FROM garages WHERE id = ?', testGarageId)).toBe(0);
    expect(await countRows(db, 'SELECT id FROM vehicles WHERE garageId = ?', testGarageId)).toBe(0);
    expect(await countRows(db, 'SELECT id FROM subscribers WHERE garageId = ?', testGarageId)).toBe(0);
    expect(await countRows(db, 'SELECT id FROM recharge_requests WHERE garageId = ?', testGarageId)).toBe(0);
    expect(await countRows(db, "SELECT sessionId FROM sessions WHERE role = 'garage' AND entityId = ?", testGarageId)).toBe(0);
    expect(await countRows(db, "SELECT id FROM private_pins WHERE id = 'garage-pin'")).toBe(0);
    expect(await countRows(db, 'SELECT id FROM pin_reservations WHERE entityId = ?', testGarageId)).toBe(0);
    expect(await countRows(db, "SELECT id FROM private_pins WHERE id = 'unrelated-pin'")).toBe(1);
    expect(await countRows(db, 'SELECT id FROM retired_pins WHERE id = ?', `hash-${testGarageId}`)).toBe(1);
    expect(((await db.prepare('SELECT status FROM garage_deletion_jobs WHERE id = ?').bind(testGarageId).first()) as any).status).toBe('completed');
    expect(await countRows(db, "SELECT id FROM activity_logs WHERE garageId = ? AND actionType = 'garage_delete'", testGarageId)).toBe(1);
  });

  it('does not let unrelated financial requests consume the garage-deletion limit', async () => {
    const db = armD1();
    await seedDeletionGarage(db, testGarageId);
    const now = Date.now();
    await db.prepare('INSERT INTO rate_limits (id, count, resetAt, expiresAt) VALUES (?, ?, ?, ?)')
      .bind('fin:admin-uid', 30, now + 60_000, now + 60_000).run();

    const response = await startDeletion(testGarageId);

    expect(response.status).toBe(202);
    const financialRow = (await db.prepare('SELECT * FROM rate_limits WHERE id = ?').bind('fin:admin-uid').first()) as any;
    expect(Number(financialRow.count)).toBe(30);
    const deletionRow = (await db.prepare('SELECT * FROM rate_limits WHERE id = ?')
      .bind(createHash('sha256').update('garage-delete:admin-uid').digest('hex')).first()) as any;
    expect(Number(deletionRow.count)).toBe(1);
  });

  it('limits new deletion starts and makes a throttled response write no garage or job data', async () => {
    const db = armD1();
    const ids = ['delete-limit-a', 'delete-limit-b', 'delete-limit-c', 'delete-limit-d'];
    for (const id of ids) {
      await insertGarage(db, { id, name: id, billingModel: 'prepaid_credits' });
    }

    for (const id of ids.slice(0, 3)) {
      expect((await startDeletion(id)).status).toBe(202);
    }
    const blocked = await startDeletion(ids[3]);
    const body = await blocked.json() as any;
    const rateLimitId = createHash('sha256').update('garage-delete:admin-uid').digest('hex');

    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('Retry-After')).toMatch(/^\d+$/);
    expect(body).toMatchObject({ success: false, code: 'RATE_LIMIT_EXCEEDED', statusCode: 429 });
    expect(body.retryAfterSeconds).toBeGreaterThan(0);
    expect(await countRows(db, 'SELECT id FROM garage_deletion_jobs WHERE id = ?', ids[3])).toBe(0);
    const fourthGarage = (await db.prepare('SELECT isDeleting FROM garages WHERE id = ?').bind(ids[3]).first()) as any;
    expect(Number(fourthGarage.isDeleting || 0)).toBe(0);
    const rateRow = (await db.prepare('SELECT count FROM rate_limits WHERE id = ?').bind(rateLimitId).first()) as any;
    expect(Number(rateRow.count)).toBe(3);
  });

  it('returns a running job and reports actual deletion counts through the Admin-only status route', async () => {
    const db = armD1();
    await seedDeletionGarage(db, testGarageId, 3);

    const start = await startDeletion(testGarageId);
    expect(start.status).toBe(202);
    const startBody = await start.json() as any;
    expect(startBody).toMatchObject({ success: true, garageId: testGarageId, status: 'running', processedRecords: 0 });
    expect(((await db.prepare('SELECT status FROM garage_deletion_jobs WHERE id = ?').bind(testGarageId).first()) as any).status).toBe('running');

    const firstStep = await stepDeletion(testGarageId, startBody.jobToken);
    expect(await firstStep.json()).toMatchObject({ status: 'running', phase: 'deleting', processedRecords: 3 });
    const status = await api.fetch(new Request(`http://localhost/api/garages/delete-status?garageId=${testGarageId}`, {
      headers: { Authorization: 'Bearer valid-admin-token' }
    }), envWithD1());
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ success: true, garageId: testGarageId, status: 'running', phase: 'deleting', processedRecords: 3 });

    await completeDeletion(testGarageId, startBody.jobToken);
    const completedStatus = await api.fetch(new Request(`http://localhost/api/garages/delete-status?garageId=${testGarageId}`, {
      headers: { Authorization: 'Bearer valid-admin-token' }
    }), envWithD1());
    expect(await completedStatus.json()).toMatchObject({
      success: true, garageId: testGarageId, status: 'completed', phase: 'complete', processedRecords: 9, retryable: false
    });

    const deniedStatus = await api.fetch(new Request(`http://localhost/api/garages/delete-status?garageId=${testGarageId}`, {
      headers: { Authorization: 'Bearer valid-garage-token-garage-a' }
    }), envWithD1());
    expect(deniedStatus.status).toBe(403);
    const deniedStep = await stepDeletion(testGarageId, startBody.jobToken, 'valid-garage-token-garage-a');
    expect(deniedStep.status).toBe(403);
  });

  it('resumes a client-step job with its token and does not overlap a still-active legacy background job', async () => {
    const db = armD1();
    await seedDeletionGarage(db, testGarageId);

    const firstStart = await startDeletion(testGarageId);
    const firstBody = await firstStart.json() as any;
    const resumedStart = await startDeletion(testGarageId);
    const resumedBody = await resumedStart.json() as any;
    expect(firstStart.status).toBe(202);
    expect(resumedStart.status).toBe(202);
    expect(resumedBody.jobToken).toBe(firstBody.jobToken);
    await completeDeletion(testGarageId, resumedBody.jobToken);

    const legacyGarageId = 'legacy-active-delete-test';
    await insertGarage(db, { id: legacyGarageId, name: 'Legacy active garage', billingModel: 'prepaid_credits' });
    await db.prepare(
      `INSERT INTO garage_deletion_jobs (id, garageId, garageName, status, phase, leaseToken, leaseExpiresAt, processedRecords)
       VALUES (?, ?, ?, 'running', 'deleting', '11111111-1111-4111-8111-111111111111', ?, 0)`
    ).bind(legacyGarageId, legacyGarageId, 'Legacy active garage', Date.now() + 60_000).run();
    const legacyStart = await startDeletion(legacyGarageId);
    expect(legacyStart.status).toBe(409);
    expect(await legacyStart.json()).toMatchObject({ code: 'GARAGE_DELETION_STILL_RUNNING', statusCode: 409 });
    expect(((await db.prepare('SELECT leaseToken FROM garage_deletion_jobs WHERE id = ?').bind(legacyGarageId).first()) as any).leaseToken)
      .toBe('11111111-1111-4111-8111-111111111111');
  });

  it('returns machine-readable codes for missing deletion targets and denied status reads', async () => {
    const db = armD1();

    const missingStart = await api.fetch(new Request('http://localhost/api/garages/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({ garageId: 'missing-garage' })
    }), envWithD1());
    expect(missingStart.status).toBe(404);
    expect(await missingStart.json()).toMatchObject({ success: false, code: 'GARAGE_NOT_FOUND', statusCode: 404 });

    const invalidGarageId = await stepDeletion('invalid garage id', 'not-a-job-token');
    expect(invalidGarageId.status).toBe(400);
    expect(await countRows(db, 'SELECT id FROM garage_deletion_jobs')).toBe(0);
    const invalidJobToken = await stepDeletion(testGarageId, 'not-a-job-token');
    expect(invalidJobToken.status).toBe(400);
    expect(await invalidJobToken.json()).toMatchObject({ code: 'INVALID_DELETION_JOB_TOKEN', statusCode: 400 });
    expect(await countRows(db, 'SELECT id FROM garage_deletion_jobs WHERE id = ?', testGarageId)).toBe(0);

    const missingStatus = await api.fetch(new Request(`http://localhost/api/garages/delete-status?garageId=missing-garage`, {
      headers: { Authorization: 'Bearer valid-admin-token' }
    }), envWithD1());
    expect(missingStatus.status).toBe(404);
    expect(await missingStatus.json()).toMatchObject({ success: false, code: 'DELETION_JOB_NOT_FOUND', statusCode: 404 });

    const deniedStatus = await api.fetch(new Request('http://localhost/api/garages/delete-status?garageId=any-garage', {
      headers: { Authorization: 'Bearer valid-garage-token-garage-a' }
    }), envWithD1());
    expect(deniedStatus.status).toBe(403);
    expect(await deniedStatus.json()).toMatchObject({ success: false, code: 'FORBIDDEN', statusCode: 403 });
  });

  it('records a safe failure after a partial batch and resumes without deleting unrelated records', async () => {
    const db = armD1();
    await seedDeletionGarage(db, testGarageId, 401);
    await insertGarage(db, { id: 'other-garage', name: 'Must remain', billingModel: 'prepaid_credits' });

    const start = await startDeletion(testGarageId);
    const startBody = await start.json() as any;
    expect(start.status).toBe(202);
    const firstStep = await stepDeletion(testGarageId, startBody.jobToken);
    expect(await firstStep.json()).toMatchObject({ status: 'running', processedRecords: 200 });

    let failNextJobPrepare = true;
    d1State.db = {
      prepare: (sql: string) => {
        if (failNextJobPrepare && sql.includes('FROM garage_deletion_jobs')) {
          failNextJobPrepare = false;
          throw new Error('D1_QUERY_FAILED:503');
        }
        return db.prepare(sql);
      }
    } as unknown as TestD1;

    const failed = await stepDeletion(testGarageId, startBody.jobToken);
    expect(failed.status).toBe(500);
    expect(await failed.json()).toMatchObject({ code: 'GARAGE_DELETION_FAILED', statusCode: 500 });
    d1State.db = db;
    const failedJob = (await db.prepare('SELECT * FROM garage_deletion_jobs WHERE id = ?').bind(testGarageId).first()) as any;
    expect(failedJob).toMatchObject({
      status: 'failed', phase: 'failed', errorCode: 'GARAGE_DELETION_FAILED', processedRecords: 200
    });
    expect(await countRows(db, 'SELECT id FROM garages WHERE id = ?', testGarageId)).toBe(1);
    expect(await countRows(db, "SELECT id FROM vehicles WHERE garageId = ? AND id = 'vehicle-0'", testGarageId)).toBe(0);
    expect(await countRows(db, "SELECT id FROM vehicles WHERE garageId = ? AND id = 'vehicle-400'", testGarageId)).toBe(1);
    expect(await countRows(db, 'SELECT id FROM garages WHERE id = ?', 'other-garage')).toBe(1);

    const retried = await startDeletion(testGarageId);
    expect(retried.status).toBe(202);
    const retryBody = await retried.json() as any;
    expect(retryBody.processedRecords).toBe(200);
    const completed = await completeDeletion(testGarageId, retryBody.jobToken);
    expect(completed).toMatchObject({ success: true, status: 'completed', processedRecords: 407 });
    expect(await countRows(db, 'SELECT id FROM garages WHERE id = ?', testGarageId)).toBe(0);
    expect(await countRows(db, 'SELECT id FROM garages WHERE id = ?', 'other-garage')).toBe(1);
    expect(await countRows(db, "SELECT id FROM activity_logs WHERE garageId = ? AND actionType = 'garage_delete'", testGarageId)).toBe(1);
  });

  it('4. POST /api/garages/delete resumes a running job after the garage root was removed', async () => {
    const db = armD1();
    await db.prepare(
      `INSERT INTO garage_deletion_jobs (id, garageId, garageName, status, phase)
       VALUES (?, ?, 'Synthetic Resume Garage', 'running', 'preparing')`
    ).bind(testGarageId, testGarageId).run();
    await db.prepare('INSERT INTO events (garageId, id) VALUES (?, ?)').bind(testGarageId, 'leftover-event').run();

    const deleteRes = await startDeletion(testGarageId);
    expect(deleteRes.status).toBe(202);
    const startBody = await deleteRes.json() as any;
    expect(startBody).toMatchObject({ success: true, status: 'running' });
    await completeDeletion(testGarageId, startBody.jobToken);
    expect(await countRows(db, 'SELECT id FROM events WHERE garageId = ?', testGarageId)).toBe(0);
    expect(((await db.prepare('SELECT status FROM garage_deletion_jobs WHERE id = ?').bind(testGarageId).first()) as any).status).toBe('completed');
  });

  it('5. GET /api/garages and GET /api/garages/:id return live garage data', async () => {
    const listRes = await api.fetch(new Request('http://localhost/api/garages', {
      headers: { 'Authorization': 'Bearer valid-admin-token' }
    }), envWithD1());

    expect(listRes.status).toBe(200);
    const listBody = await listRes.json() as any;
    expect(listBody.success).toBe(true);
    expect(Array.isArray(listBody.garages)).toBe(true);

    const getRes = await api.fetch(new Request(`http://localhost/api/garages/${testGarageId}`, {
      headers: { 'Authorization': 'Bearer valid-admin-token' }
    }), envWithD1());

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
    }), envWithD1());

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
    }), envWithD1());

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
    }), envWithD1());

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
    }), envWithD1());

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
      }), envWithD1());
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
    }), envWithD1());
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
